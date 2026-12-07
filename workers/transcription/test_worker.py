import copy
import hashlib
import json
import math
import struct
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

from protocol import CONFIGURATION, MODEL, REVISION
from worker import check_health, process, speech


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

    def transcribe(self, pcm, sample_rate, *, hints=None, speaker_name=''):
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


class WorkerTests(unittest.TestCase):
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

    def test_room_noise_ending_in_a_breath_is_silence(self):
        heard, checkpoint = self.recognize(audio((9.86, 0), (0.14, 1600)))
        self.assertEqual(heard, [])
        self.assertEqual((checkpoint['text'], checkpoint['transcribed']), ('', False))

    def test_speech_spread_across_a_source_is_recognized_whole(self):
        self.assertEqual(len(speech(audio((1, 4000), (8, 0), (1, 4000)))), 10 * 24000 * 2)

    def claim(self):
        return {'run': 'run', 'attempt': 'attempt', 'credential': 'fixture-credential',
                'work': {'model': {'identifier': MODEL, 'revision': REVISION, 'precision': 'float16',
                                   'configuration': copy.deepcopy(CONFIGURATION)},
                         'sources': [], 'hints': {}}}

    def test_mismatching_pinned_model_cannot_fetch_any_source(self):
        control = Control()
        claim = self.claim()
        claim['work']['model']['configuration']['num_beams'] = 2
        claim['work']['sources'] = [{'complete': False}]
        process(control, None, claim)
        self.assertEqual([action for action, _, _ in control.actions], ['finish'])
        self.assertIs(control.actions[0][1]['unsupported_model'], True)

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
        clock = {'t': 0.0}

        def fast_monotonic():
            clock['t'] += 12.0
            return clock['t']

        with mock.patch('threading.Event.wait', fast_heartbeat_wait), mock.patch('worker.time.monotonic', fast_monotonic):
            process(control, SlowRecognizer(), claim)
        actions = [action for action, _, _ in control.actions]
        self.assertIn('source', actions)
        self.assertNotIn('checkpoint', actions)
        self.assertNotIn('finish', actions)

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

    def test_malformed_claim_without_model_is_retryable_not_unsupported_model(self):
        control = Control()
        claim = {'run': 'r', 'attempt': 'a', 'credential': 'c', 'work': {}}
        process(control, None, claim)
        self.assertEqual([action for action, _, _ in control.actions], ['finish'])
        self.assertIs(control.actions[0][1].get('retry'), True)
        self.assertNotIn('unsupported_model', control.actions[0][1])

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
