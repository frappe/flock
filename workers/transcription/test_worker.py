import copy
import hashlib
import json
import math
import struct
import sys
import tempfile
import threading
import time
import types
import unittest
from pathlib import Path
from unittest import mock

import worker
from protocol import CONFIGURATION, MODEL, REVISION
from recognizer import TrelisRecognizer
from worker import FRAME, check_health, drain, main, process, speech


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

    def test_speech_edge_cases_and_numpy_stdlib_parity(self):
        class FakeArray:
            def __init__(self, data):
                self._data = data

            def __len__(self):
                return len(self._data)

            def __getitem__(self, item):
                return FakeArray(self._data[item])

            def reshape(self, _rows, cols):
                return FakeArray([self._data[i:i + cols] for i in range(0, len(self._data), cols)])

            def _cmp(self, fn):
                if self._data and isinstance(self._data[0], list):
                    return FakeArray([[fn(x) for x in row] for row in self._data])
                return FakeArray([fn(x) for x in self._data])

            def __gt__(self, value):
                return self._cmp(lambda x: x > value)

            def __lt__(self, value):
                return self._cmp(lambda x: x < value)

            def __or__(self, other):
                if self._data and isinstance(self._data[0], list):
                    return FakeArray([
                        [a or b for a, b in zip(r1, r2, strict=True)]
                        for r1, r2 in zip(self._data, other._data, strict=True)
                    ])
                return FakeArray([a or b for a, b in zip(self._data, other._data, strict=True)])

            def any(self, axis=None):
                if axis == 1:
                    return FakeArray([any(row) for row in self._data])
                return any(self._data)

            def sum(self):
                return sum(1 for x in self._data if x)

        class FakeNumpy:
            @staticmethod
            def frombuffer(buf, dtype='<i2'):
                assert dtype == '<i2'
                return FakeArray(list(memoryview(buf).cast('h')))

            @staticmethod
            def flatnonzero(arr):
                return [i for i, v in enumerate(arr._data) if v]

        def pack(samples):
            return struct.pack(f'<{len(samples)}h', *samples)

        trailing_partial = pack([0] * (FRAME * 30) + ([500] + [0] * (FRAME - 1)) * 12 + [0] * 10 + [-32768] + [0] * 50)
        int16_min_only = pack([0] * (FRAME * 30) + ([-32768] + [0] * (FRAME - 1)) * 13 + [0] * (FRAME * 30))
        boundary_silent = pack(([128, -128] + [0] * (FRAME - 2)) * 20)
        short_partial = pack([-32768] * 100)
        cases = [
            b'',
            trailing_partial,
            int16_min_only,
            boundary_silent,
            short_partial,
            audio((8.5, 0), (1.5, 4000)),
            audio((9.86, 0), (0.14, 1600)),
        ]
        real_np = worker._np
        np_impls = [FakeNumpy] + ([real_np] if real_np is not None else [])
        for pcm in cases:
            with mock.patch.object(worker, '_np', None):
                expected = speech(pcm)
            for impl in np_impls:
                with mock.patch.object(worker, '_np', impl):
                    self.assertEqual(speech(pcm), expected)

        with mock.patch.object(worker, '_np', None):
            self.assertEqual(speech(b''), b'')
            self.assertEqual(speech(boundary_silent), b'')
            self.assertEqual(speech(short_partial), b'')
            self.assertGreater(len(speech(trailing_partial)), 0)
            self.assertGreater(len(speech(int16_min_only)), 0)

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
        self.assertEqual([a for a, _, _ in stop_control.actions].count('claim'), 1)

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
                'FLOCK_TRANSCRIPTION_MODEL_CACHE': tmp,
            }
            for result, code in ((True, 0), (False, 1)):
                with (mock.patch.dict('os.environ', env), mock.patch.object(sys, 'argv', ['worker.py', '--drain']),
                      mock.patch('worker.TrelisRecognizer', return_value=Recognizer()),
                      mock.patch('worker.drain', return_value=result)):
                    self.assertEqual(main(), code)

    def test_recognizer_encodes_features_once_across_language_detection_and_generation(self):
        encoder_out = object()
        encoder = mock.Mock(return_value=encoder_out)
        tokenizer = mock.Mock(
            convert_ids_to_tokens=mock.Mock(return_value='<|en|>'),
            convert_tokens_to_ids=mock.Mock(side_effect={'<|startoftranscript|>': 1, '<|transcribe|>': 3, '<|notimestamps|>': 4}.__getitem__),
            get_prompt_ids=mock.Mock(return_value=types.SimpleNamespace(tolist=lambda: [8, 9])),
            decode=mock.Mock(return_value='Hello'),
        )
        prefix = [8, 9, 1, 2, CONFIGURATION['mixedcode_token_id'], 3, 4]

        class Sliceable(list):
            def __getitem__(self, item):
                value = super().__getitem__(item)
                return Sliceable(value) if isinstance(item, slice) else value

            def tolist(self):
                return list(self)

        class FakeArray:
            def astype(self, *_args):
                return self

            def __truediv__(self, _value):
                return [0.1]

        inputs = types.SimpleNamespace(input_features=object(), attention_mask=object(), to=lambda *_, **__: inputs)
        fake_torch = types.SimpleNamespace(
            from_numpy=lambda value: types.SimpleNamespace(numpy=lambda: value),
            inference_mode=lambda: mock.MagicMock(__enter__=lambda *_: None, __exit__=lambda *_: False),
            tensor=lambda value, **_: value,
        )
        fake_np = types.SimpleNamespace(int16='int16', float32='float32', frombuffer=lambda *_, **__: FakeArray())
        fake_ta_fn = types.SimpleNamespace(resample=lambda waveform, *_: waveform)
        fake_ta = types.SimpleNamespace(functional=fake_ta_fn)

        rec = TrelisRecognizer.__new__(TrelisRecognizer)
        rec.torch = fake_torch
        rec.processor = mock.Mock(return_value=inputs, tokenizer=tokenizer)
        rec.model = mock.Mock(
            device='cuda:0', dtype='float16',
            config=types.SimpleNamespace(max_target_positions=448),
            generation_config=types.SimpleNamespace(lang_to_id={'<|en|>': 2}, eos_token_id=5),
            get_encoder=mock.Mock(return_value=encoder),
            detect_language=mock.Mock(return_value=[2]),
            generate=mock.Mock(return_value=types.SimpleNamespace(sequences=[Sliceable([*prefix, 42, 5])])),
        )
        with mock.patch.dict(sys.modules, {'numpy': fake_np, 'torchaudio': fake_ta, 'torchaudio.functional': fake_ta_fn}):
            text = rec.transcribe(b'\x01\x00' * 240, 24000, hints={'title': 'Standup', 'participant_names': [], 'vocabulary_version': CONFIGURATION['vocabulary_version']})

        self.assertEqual(text, 'Hello')
        encoder.assert_called_once_with(inputs.input_features)
        self.assertIs(rec.model.detect_language.call_args.kwargs['encoder_outputs'], encoder_out)
        self.assertNotIn('input_features', rec.model.detect_language.call_args.kwargs)
        self.assertIs(rec.model.generate.call_args.kwargs['encoder_outputs'], encoder_out)
        self.assertNotIn('input_features', rec.model.generate.call_args.kwargs)
