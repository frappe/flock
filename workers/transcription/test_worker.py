import hashlib
import io
import json
import math
import struct
import sys
import tempfile
import threading
import time
import unittest
import wave
from email.parser import BytesParser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

from detector import Detector
from gateway import Gateway
from protocol import Source, WorkError
from worker import Control as HttpControl, check_health, drain, main, process, speech


class Control:
    def __init__(self, audio=None):
        self.actions = []
        self.audio = audio

    def call(self, action, payload, source=None):
        self.actions.append((action, payload, source))
        return {'pcm': self.audio.hex()} if action == 'source' else None


class Recognizer:
    def __init__(self):
        self.heard = []

    def transcribe(self, pcm, sample_rate, _gone):
        self.heard.append(len(pcm) / 2 / sample_rate)
        return 'I felt it in my bones'


def audio(*parts):
    """24 kHz PCM from (seconds, amplitude) parts: a tone when loud, faint noise otherwise."""
    samples = []
    for seconds, amplitude in parts:
        samples += [round(amplitude * math.sin(i / 7)) if amplitude > 100 else (i * 7919) % 61 - 30
                    for i in range(int(seconds * 24000))]
    return struct.pack(f'<{len(samples)}h', *samples)


_REAL_EVENT_WAIT = threading.Event.wait


def fast_heartbeat_wait(ev, timeout=None):
    return _REAL_EVENT_WAIT(ev, 0.01 if timeout in (5.0, 2.0) else timeout)


class Deaf:
    def voiced(self, _pcm):
        return None

    def close(self):
        pass


class ByLoudness(unittest.TestCase):
    def setUp(self):
        patched = mock.patch('worker.Detector', Deaf)
        patched.start()
        self.addCleanup(patched.stop)


class WorkerTests(ByLoudness):
    def source(self, pcm):
        return {'source_id': 's', 'speaker_id': 'ada', 'speaker_name': 'Ada', 'start_ms': 0,
                'end_ms': len(pcm) / 48, 'size': len(pcm), 'sha256': hashlib.sha256(pcm).hexdigest(),
                'sample_rate': 24000, 'complete': False}

    def recognize(self, pcm):
        control, recognizer = Control(pcm), Recognizer()
        claim = self.claim()
        claim['work']['sources'] = [self.source(pcm)]
        process(control, recognizer, claim)
        [checkpoint] = [payload for action, payload, _ in control.actions if action == 'checkpoint']
        return recognizer.heard, checkpoint

    def test_a_turn_starting_at_the_end_of_a_source_is_recognized_without_the_quiet_before_it(self):
        heard, checkpoint = self.recognize(audio((8.5, 0), (1.5, 4000)))
        self.assertEqual(len(heard), 1)
        self.assertAlmostEqual(heard[0], 2.0, delta=0.05)
        self.assertIs(checkpoint['transcribed'], True)
        self.assertEqual(checkpoint['samples'], round(heard[0] * 24000))

    def test_room_noise_ending_in_a_breath_is_silence(self):
        heard, checkpoint = self.recognize(audio((9.86, 0), (0.14, 1600)))
        self.assertEqual(heard, [])
        self.assertEqual((checkpoint['text'], checkpoint['transcribed']), ('', False))

    def test_a_long_pause_inside_a_source_is_shortened_to_a_second(self):
        pcm, turn = audio((1, 4000), (8, 0), (1, 4000)), 3 * 24000
        heard = speech(pcm)
        self.assertEqual(len(heard), 3 * 24000 * 2)
        self.assertEqual((heard[:turn], heard[turn:]), (pcm[:turn], pcm[-turn:]))

    def test_a_short_pause_inside_a_source_is_kept(self):
        pcm = audio((1, 4000), (0.9, 0), (1, 4000))
        self.assertEqual(speech(pcm), pcm)

    def test_sound_that_is_not_speech_is_left_out(self):
        pcm = audio((1, 4000), (4, 900), (1, 4000))
        marks = [True] * 25 + [False] * 100 + [True] * 25
        self.assertEqual(speech(pcm, lambda _pcm: marks), pcm[:72000] + pcm[-72000:])
        self.assertEqual(speech(pcm, lambda _pcm: [False] * 150), b'')
        self.assertEqual(speech(pcm, lambda _pcm: None), pcm)

    def claim(self):
        return {'run': 'run', 'attempt': 'attempt', 'credential': 'fixture-credential',
                'work': {'model': {'identifier': 'Trelis/whisper-hinglish-preview'}, 'sources': [], 'hints': {}}}

    def test_completed_sources_do_not_invoke_recognition_again(self):
        control = Control()
        claim = self.claim()
        claim['work']['sources'] = [{'complete': True}]
        process(control, None, claim)
        self.assertEqual([action for action, _, _ in control.actions], ['finish'])
        self.assertIs(control.actions[0][1]['retry'], False)

    def test_unexpected_source_exception_marks_incomplete_without_crashing(self):
        class CrashingRecognizer:
            def transcribe(self, *_args, **_kwargs):
                raise KeyError('unexpected decoder failure')

        pcm = audio((1.5, 4000))
        control = Control(pcm)
        claim = self.claim()
        claim['work']['sources'] = [self.source(pcm)]
        process(control, CrashingRecognizer(), claim)
        self.assertEqual([action for action, _, _ in control.actions], ['source', 'finish'])
        self.assertIs(control.actions[-1][1]['retry'], True)

    def test_malformed_sources_reports_retry_and_updates_health_stats(self):
        control = Control()
        claim = self.claim()
        claim['work']['sources'] = 'not-a-list'
        stats = {'completed_jobs': 0, 'failed_jobs': 0}
        process(control, None, claim, stats=stats)
        self.assertEqual([action for action, _, _ in control.actions], ['finish'])
        self.assertIs(control.actions[0][1]['retry'], True)
        self.assertEqual(stats['failed_jobs'], 1)

    def test_heartbeat_unexpected_exception_sets_lost_after_grace_and_aborts_checkpoint(self):
        class FailingHeartbeatControl(Control):
            def call(self, action, payload, source=None):
                if action == 'heartbeat':
                    raise RuntimeError('unexpected tls socket bug')
                return super().call(action, payload, source)

        pcm = audio((1.5, 4000))
        control = FailingHeartbeatControl(pcm)

        class SlowRecognizer:
            def transcribe(self, *_args, **_kwargs):
                time.sleep(0.15)
                return 'late text'

        claim = self.claim()
        claim['work']['sources'] = [self.source(pcm)]
        clock, hard_exits = {'t': 0.0}, []

        def fast_monotonic():
            clock['t'] += 12.0
            return clock['t']

        with mock.patch('threading.Event.wait', fast_heartbeat_wait), mock.patch('worker.time.monotonic', fast_monotonic):
            process(control, SlowRecognizer(), claim, hard_exit_grace_s=0.03, on_hard_exit=hard_exits.append)
        actions = [action for action, _, _ in control.actions]
        self.assertIn('source', actions)
        self.assertNotIn('checkpoint', actions)
        self.assertNotIn('finish', actions)
        self.assertEqual(hard_exits, [2])

    def test_check_health_validates_readiness_and_staleness(self):
        with tempfile.TemporaryDirectory() as tmp:
            health = Path(tmp) / 'health.json'
            self.assertEqual(check_health(str(health))[0], False)
            health.write_text(json.dumps({'model_ready': True, 'last_ok_at': int(time.time() * 1000)}), encoding='utf-8')
            ok, data = check_health(str(health), max_age_s=60)
            self.assertTrue(ok)
            self.assertTrue(data['model_ready'])
            health.write_text(json.dumps({'model_ready': False, 'last_ok_at': int(time.time() * 1000)}), encoding='utf-8')
            self.assertFalse(check_health(str(health), max_age_s=60)[0])
            health.write_text(json.dumps({'model_ready': True, 'last_ok_at': int((time.time() - 120) * 1000)}), encoding='utf-8')
            self.assertFalse(check_health(str(health), max_age_s=60)[0])

    def test_stalled_recognizer_drops_lease_and_stops_refreshing_health(self):
        pcm = audio((1.5, 4000))
        control = Control(pcm)

        class WedgedRecognizer:
            def transcribe(self, *_args, **_kwargs):
                time.sleep(0.18)
                return 'too late'

        claim = self.claim()
        claim['work']['sources'] = [self.source(pcm)]
        stats = {'model_ready': True, 'last_ok_at': 1000, 'completed_jobs': 0, 'failed_jobs': 0}
        hard_exits = []
        with mock.patch('threading.Event.wait', fast_heartbeat_wait):
            process(control, WedgedRecognizer(), claim, stats=stats, stall_timeout_s=0.025,
                    hard_exit_grace_s=0.03, on_hard_exit=hard_exits.append)
        actions = [action for action, _, _ in control.actions]
        self.assertLessEqual(actions.count('heartbeat'), 4)
        self.assertNotIn('checkpoint', actions)
        self.assertNotIn('finish', actions)
        self.assertEqual(hard_exits, [2])

    def test_stopping_event_aborts_in_flight_job_cleanly(self):
        pcm = audio((1.5, 4000))
        control = Control(pcm)
        stopping = threading.Event()
        stopping.set()
        claim = self.claim()
        claim['work']['sources'] = [self.source(pcm)]
        process(control, Recognizer(), claim, stopping=stopping)
        self.assertEqual(control.actions, [])

    def test_stopping_during_wedged_transcribe_invokes_hard_exit_after_grace(self):
        pcm = audio((1.5, 4000))
        control = Control(pcm)
        stopping = threading.Event()

        class WedgedOnStopRecognizer:
            def transcribe(self, *_args, **_kwargs):
                stopping.set()
                time.sleep(0.15)
                return 'ignored'

        claim = self.claim()
        claim['work']['sources'] = [self.source(pcm)]
        hard_exits = []
        with mock.patch('threading.Event.wait', fast_heartbeat_wait):
            process(control, WedgedOnStopRecognizer(), claim, stopping=stopping,
                    hard_exit_grace_s=0.025, on_hard_exit=hard_exits.append)
        self.assertEqual(hard_exits, [2])
        actions = [action for action, _, _ in control.actions]
        self.assertNotIn('checkpoint', actions)
        self.assertNotIn('finish', actions)

    def _queue_control(self, items, pcm):
        class QueueControl(Control):
            def __init__(self, queued, raw):
                super().__init__(raw)
                self.items = list(queued)

            def call(self, action, payload, source=None):
                if action == 'claim':
                    self.actions.append((action, payload, source))
                    item = self.items.pop(0) if self.items else None
                    if isinstance(item, Exception):
                        raise item
                    return item
                return super().call(action, payload, source)

        return QueueControl(items, pcm)

    def test_drain_waits_through_retry_backoff_and_stops_mid_drain(self):
        pcm = audio((1.5, 4000))
        first, second = self.claim(), self.claim()
        first['work']['sources'] = [self.source(pcm)]
        second['work']['sources'] = [self.source(pcm)]
        control, recognizer = self._queue_control([first, None, None, second], pcm), Recognizer()
        stats = {'completed_jobs': 0, 'failed_jobs': 0, 'consecutive_errors': 2, 'last_ok_at': None}
        self.assertTrue(drain(control, recognizer, stats=stats, empty_polls=3, poll_interval=0))
        self.assertEqual((stats['completed_jobs'], stats['consecutive_errors']), (2, 0))
        self.assertEqual(len(recognizer.heard), 2)

        stopping = threading.Event()
        stop_control = self._queue_control([first, second], pcm)

        class StoppingRecognizer(Recognizer):
            def transcribe(self, *args, **kwargs):
                stopping.set()
                return super().transcribe(*args, **kwargs)

        self.assertTrue(drain(stop_control, StoppingRecognizer(), stopping=stopping, empty_polls=3, poll_interval=0))
        self.assertEqual([a for a, _, _ in stop_control.actions], ['claim', 'source', 'checkpoint'])

    def test_reports_ready_only_after_control_accepts_a_claim(self):
        pcm = audio((1.5, 4000))
        control = self._queue_control([WorkError('control_refused'), None], pcm)
        stats = {'consecutive_errors': 0, 'last_ok_at': None}
        with mock.patch('builtins.print') as printed:
            self.assertFalse(drain(control, Recognizer(), stats=stats, error_delay=0, max_errors=1))
            self.assertNotIn(mock.call('Transcription worker ready', flush=True), printed.mock_calls)
            self.assertIsNone(stats['last_ok_at'])
            self.assertTrue(drain(control, Recognizer(), stats=stats))
            self.assertEqual(printed.mock_calls.count(mock.call('Transcription worker ready', flush=True)), 1)

    def test_drain_counts_errors_continues_past_failures_and_sets_exit_code(self):
        pcm = audio((1.5, 4000))
        job = self.claim()
        job['work']['sources'] = [self.source(pcm)]
        stats = {'completed_jobs': 0, 'failed_jobs': 0, 'consecutive_errors': 0, 'last_ok_at': None}

        class BrokenControl(Control):
            def __init__(self, items, fail_finishes=None):
                super().__init__(pcm)
                self.items = list(items)
                self.fail_finishes = fail_finishes

            def call(self, action, payload, source=None):
                if action == 'claim':
                    return self.items.pop(0) if self.items else None
                if action == 'finish' and (self.fail_finishes is None or (not payload.get('retry') and self.fail_finishes > 0)):
                    if self.fail_finishes is not None:
                        self.fail_finishes -= 1
                    raise RuntimeError('transient finish failure')
                return super().call(action, payload, source)

        recovering = BrokenControl([job, job], fail_finishes=1)
        self.assertTrue(drain(recovering, Recognizer(), stats=stats, empty_polls=1, error_delay=0, max_errors=2))
        self.assertEqual((stats['completed_jobs'], stats['consecutive_errors']), (1, 0))

        broken = BrokenControl([job, job])
        self.assertFalse(drain(broken, Recognizer(), stats=stats, empty_polls=1, error_delay=0, max_errors=2))
        self.assertEqual(stats['consecutive_errors'], 2)

        with tempfile.TemporaryDirectory() as tmp:
            key = Path(tmp) / 'key'
            key.write_text('secret', encoding='utf-8')
            env = {
                'FLOCK_TRANSCRIPTION_CONTROL': 'http://127.0.0.1:18464',
                'FLOCK_TRANSCRIPTION_KEY_FILE': str(key),
                'STT_URL': 'http://127.0.0.1:9/v1',
                'STT_API_KEY_FILE': str(key),
            }
            for result, code in ((True, 0), (False, 1)):
                with (mock.patch.dict('os.environ', env), mock.patch.object(sys, 'argv', ['worker.py', '--drain']),
                      mock.patch('worker.drain', return_value=result)):
                    self.assertEqual(main(), code)

    def test_a_refusing_gateway_stops_the_job_and_a_bad_clip_does_not(self):
        pcm = audio((1.5, 4000))
        for transient, calls in ((True, 1), (False, 2)):
            control, claim = Control(pcm), self.claim()
            claim['work']['sources'] = [self.source(pcm), dict(self.source(pcm), source_id='t')]
            recognizer = mock.Mock(transcribe=mock.Mock(side_effect=WorkError('gateway_refused', transient=transient)))
            process(control, recognizer, claim)
            self.assertEqual(recognizer.transcribe.call_count, calls)
            self.assertIs(control.actions[-1][1]['retry'], True)


class DetectorTests(unittest.TestCase):
    def detector(self, code, timeout=20):
        detector = Detector([sys.executable, '-c', 'import struct, sys, time\nread, write = sys.stdin.buffer.read, sys.stdout.buffer\n' + code], timeout)
        self.addCleanup(detector.close)
        return detector

    def test_the_real_detector_hears_speech(self):
        detector = Detector()
        self.addCleanup(detector.close)
        with wave.open(str(Path(__file__).parents[2] / 'tests/fixtures/captions/english.wav')) as fixture:
            self.assertEqual(fixture.getparams()[:3], (1, 2, 16000))
            samples = memoryview(fixture.readframes(fixture.getnframes())).cast('h')
        marks = detector.voiced(b''.join(struct.pack('<h', samples[i * 2 // 3]) for i in range(len(samples) * 3 // 2)))
        self.assertGreater(sum(marks), len(marks) // 3)

    def test_the_real_detector_ignores_a_tone_and_silence(self):
        detector = Detector()
        self.addCleanup(detector.close)
        self.assertEqual(detector.voiced(audio((1.01, 4000))), [False] * 26)
        self.assertEqual(detector.voiced(audio((0.5, 0))), [False] * 13)

    def test_answers_are_probabilities_in_tenths(self):
        detector = self.detector("read(struct.unpack('<I', read(4))[0]); write.write(b'0239\\n'); write.flush(); time.sleep(60)")
        self.assertEqual(detector.voiced(bytes(7000)), [False, False, True, True])

    def test_a_detector_that_ends_hangs_or_miscounts_is_given_up_on(self):
        for code in ('', 'time.sleep(60)', "write.write(b'33\\n'); write.flush(); time.sleep(60)"):
            detector = self.detector(code, timeout=0.5)
            with mock.patch('sys.stderr', io.StringIO()):
                self.assertIsNone(detector.voiced(bytes(480000)))
            self.assertIsNone(detector.voiced(bytes(480000)))
            self.assertIsNone(detector.process)


class GatewayTests(ByLoudness):
    def setUp(self):
        super().setUp()
        self.answers, self.requests, self.answered = [], [], lambda: None
        test = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                body = self.rfile.read(int(self.headers['content-length']))
                test.requests.append((self.path, self.headers, body))
                status, answer = test.answers.pop(0)
                self.send_response(status)
                if status == 302:
                    self.send_header('location', '/elsewhere')
                self.end_headers()
                self.wfile.write(answer)
                test.answered()

            def do_GET(self):
                test.requests.append((self.path, self.headers, b''))
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'{"text": "followed"}')

            def log_message(self, *_args):
                pass

        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        key = Path(directory.name) / 'key'
        key.write_text('fixture\n', encoding='utf-8')
        self.gateway = Gateway(f'http://127.0.0.1:{server.server_port}/openai/v1/', key, waits=(0, 0))

    def test_uploads_a_wav_and_returns_its_text(self):
        pcm = audio((0.5, 4000))
        self.answers = [(200, b'{"text": " Hello. "}')]
        self.assertEqual(self.gateway.transcribe(pcm, 24000, lambda _wait: False), 'Hello.')
        [(path, headers, body)] = self.requests
        self.assertEqual((path, headers['authorization']), ('/openai/v1/audio/transcriptions', 'Bearer fixture'))
        form = BytesParser().parsebytes(b'content-type: ' + headers['content-type'].encode() + b'\r\n\r\n' + body)
        model, clip = form.get_payload()
        self.assertEqual(model.get_payload(), 'morph/transcribe')
        with wave.open(io.BytesIO(clip.get_payload(decode=True))) as sound:
            self.assertEqual((sound.getframerate(), sound.getnchannels(), sound.readframes(-1)), (24000, 1, pcm))

    def test_a_chosen_language_is_sent_as_two_letters(self):
        gateway = Gateway(self.gateway.url.removesuffix('/audio/transcriptions'), self.gateway.key_file, language='en-US')
        self.answers = [(200, b'{"text": "Hi"}')]
        gateway.transcribe(b'\0\0', 24000, lambda _wait: False)
        self.assertIn(b'name="language"\r\n\r\nen\r\n', self.requests[0][2])

    def test_waits_out_a_rate_limit_but_not_a_refusal(self):
        self.answers = [(429, b''), (503, b''), (200, b'{"text": "Hi"}')]
        self.assertEqual(self.gateway.transcribe(b'\0\0', 24000, lambda _wait: False), 'Hi')
        for status, transient, calls in ((503, True, 3), (402, True, 1), (302, True, 1), (400, False, 1)):
            self.requests, self.answers = [], [(status, b'')] * calls
            with self.assertRaises(WorkError) as caught:
                self.gateway.transcribe(b'\0\0', 24000, lambda _wait: False)
            self.assertEqual((caught.exception.transient, len(self.requests)), (transient, calls))

    def test_an_unreadable_answer_ends_the_attempt_and_an_unstorable_one_skips_the_clip(self):
        for answer, transient in ((b'<html>', True), (b'{}', True), (b'[]', True), (b'{"text": null}', True),
                                  (b'{"text": "a\\u0000"}', False), (json.dumps({'text': 'a' * 8001}).encode(), False)):
            self.requests, self.answers = [], [(200, answer)]
            with self.assertRaises(WorkError) as caught:
                self.gateway.transcribe(b'\0\0', 24000, lambda _wait: False)
            self.assertEqual((caught.exception.transient, len(self.requests)), (transient, 1))

    def run_clip(self, control, stopping=None):
        claim = WorkerTests.claim(self)
        claim['work']['sources'] = [WorkerTests.source(self, control.audio)]
        process(control, self.gateway, claim, stopping=stopping)
        self.assertNotIn('finish', [action for action, _, _ in control.actions])

    def test_stopping_sends_nothing_more(self):
        class StoppingControl(Control):
            def call(self, action, payload, source=None):
                if action == 'source':
                    stopping.set()
                return super().call(action, payload, source)

        stopping = threading.Event()
        self.run_clip(StoppingControl(audio((1.5, 4000))), stopping)
        self.assertEqual(self.requests, [])

        stopping = threading.Event()
        self.gateway.waits, self.answers = (0.5, 0.5), [(429, b'')] * 3
        self.answered = lambda: threading.Timer(0.1, stopping.set).start()
        self.run_clip(Control(audio((1.5, 4000))), stopping)
        self.assertEqual(len(self.requests), 1)

    def test_a_refused_heartbeat_ends_the_wait_at_once(self):
        class FencedControl(Control):
            def call(self, action, payload, source=None):
                if action == 'heartbeat':
                    beats.append(action)
                    raise WorkError('control_refused')
                return super().call(action, payload, source)

        beats = []
        self.gateway.waits, self.answers = (60, 60), [(429, b'')]
        with mock.patch('threading.Event.wait', lambda ev, timeout=None: _REAL_EVENT_WAIT(ev, 0.3 if timeout == 5.0 else timeout)):
            self.run_clip(FencedControl(audio((1.5, 4000))))
        self.assertEqual((len(self.requests), len(beats)), (1, 1))

    def test_rejects_a_url_with_credentials_and_a_malformed_key(self):
        for url in ('https://:secret@host/v1', 'https://user@host/v1', 'ftp://host/v1', 'https://host/v1?key=a'):
            with self.assertRaises(ValueError):
                Gateway(url, self.gateway.key_file)
        for key in ('', 'two\nlines'):
            self.gateway.key_file.write_text(key, encoding='utf-8')
            with self.assertRaises(WorkError):
                self.gateway.key()
        self.gateway.key_file.unlink()
        with self.assertRaises(WorkError):
            self.gateway.transcribe(b'\0\0', 24000, lambda _wait: False)
        self.assertEqual(self.requests, [])

    def test_control_refusing_one_source_is_not_an_outage(self):
        control = HttpControl(self.gateway.url.split('/openai')[0], 'fixture')
        for status, transient in ((403, False), (404, False), (429, True), (503, True)):
            self.answers = [(status, b'')]
            with self.assertRaises(WorkError) as caught:
                control.call('source', {}, source='s')
            self.assertIs(caught.exception.transient, transient)
        for bad_source in ('../recording-finish', 'a/b', 'x?y=1', ''):
            with self.assertRaises(WorkError):
                control.call('source', {}, source=bad_source)
            with self.assertRaises(WorkError):
                Source.parse(dict(
                    source_id=bad_source, speaker_id='u1', speaker_name='Alice',
                    start_ms=0, end_ms=1000, size=48000, sample_rate=24000,
                    sha256='0' * 64, encoding='pcm_s16le',
                ))


if __name__ == '__main__':
    unittest.main()
