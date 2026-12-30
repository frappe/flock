"""Run a leased batch job through the internal Flock control interface."""

import json
import os
import signal
import sys
import threading
import time
from pathlib import Path
from uuid import uuid4
from urllib.error import HTTPError
from http.client import HTTPException
from urllib.request import Request, build_opener

from detector import Detector
from gateway import Gateway, NoRedirect
from protocol import SAFE_SOURCE_ID, Source, WorkError, origin


class Control:
    def __init__(self, url, secret):
        self.url = origin(url, allow_http=True)
        if self.url.startswith('http://') and not self.url.startswith(('http://127.0.0.1:', 'http://[::1]:')):
            raise ValueError('Cleartext control requires a loopback tunnel')
        self.secret = secret
        self.worker = uuid4().hex
        self.opener = build_opener(NoRedirect())

    def call(self, action, payload, source=None):
        path = '/internal/v1/transcription-' + action
        if source is not None:
            if not isinstance(source, str) or not SAFE_SOURCE_ID.fullmatch(source):
                raise WorkError('invalid_manifest', transient=False)
            path += '/' + source
        req = Request(self.url + path, json.dumps(dict(payload, pool='transcription', worker=self.worker), ensure_ascii=False).encode(),
                      headers={'authorization': 'Bearer ' + self.secret, 'x-flock-protocol': '1',
                               'content-type': 'application/json'}, method='POST')
        try:
            with self.opener.open(req, timeout=9) as response:
                return json.loads(response.read(24 * 1024 * 1024))
        except HTTPError as error:
            error.close()
            raise WorkError('control_refused', transient=error.code not in (403, 404)) from None
        except (OSError, HTTPException, ValueError):
            raise WorkError('control_unavailable', transient=True) from None


FRAME = 480
LEVEL = 128
MIN_SOUNDING_FRAMES = 13
PAD_FRAMES = 25


def speech(pcm: bytes, voiced=None) -> bytes:
    """The part of a source worth recognizing, or nothing.

    A turn often begins in the last moment of a 10 s source. Given seconds of
    room noise ending in a breath, the model detects the wrong language and
    repeats one token until it runs out, so every attempt fails and the source
    becomes a gap; given the breath alone, it invents a word. The provider also
    bills every second it is sent. Recognize only the sounding frames with
    half a second around each, which shortens longer pauses to one second, and
    treat a source with under a quarter second of sound as silence.

    Sound alone also keeps breathing and other people heard through this
    microphone, so when `voiced` can tell which 40 ms hold speech, its answer
    decides instead.
    """
    if not pcm:
        return b''
    signal = memoryview(pcm).cast('h')
    sounding = [i for i in range(0, len(signal), FRAME) if max(map(abs, signal[i:i + FRAME])) > LEVEL]
    if len(sounding) < MIN_SOUNDING_FRAMES:
        return b''
    marks = voiced(pcm) if voiced else None
    if marks is not None:
        sounding = [i for i in range(0, len(signal), FRAME) if marks[i // (2 * FRAME)]]
        if len(sounding) < MIN_SOUNDING_FRAMES:
            return b''
    pad = PAD_FRAMES * FRAME
    spans = []
    for i in sounding:
        start, end = max(0, i - pad), min(len(signal), i + FRAME + pad)
        if spans and start <= spans[-1][1]:
            spans[-1][1] = end
        else:
            spans.append([start, end])
    return b''.join(pcm[2 * start:2 * end] for start, end in spans)


def _write_health(path_str, state):
    if not path_str:
        return
    try:
        target = Path(path_str)
        tmp = target.with_suffix(target.suffix + '.tmp')
        tmp.write_text(json.dumps(state, sort_keys=True) + '\n', encoding='utf-8')
        os.replace(tmp, target)
    except OSError:
        pass


def check_health(path_str, max_age_s=60):
    try:
        data = json.loads(Path(path_str).read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return False, None
    last_ok = data.get('last_ok_at')
    if not data.get('model_ready') or not isinstance(last_ok, (int, float)):
        return False, data
    age_s = (time.time() * 1000 - last_ok) / 1000.0
    return age_s <= max_age_s, data


def process(control, recognizer, claim, stats=None, health_file=None, stopping=None,
            stall_timeout_s=None, hard_exit_grace_s=None, on_hard_exit=None, detector=None):
    fence = {key: claim[key] for key in ('run', 'attempt', 'credential')}
    job = claim.get('work')
    if not isinstance(job, dict):
        control.call('finish', dict(fence, retry=True))
        if stats is not None:
            stats['failed_jobs'] += 1
        return
    if stall_timeout_s is None:
        stall_timeout_s = float(os.environ.get('FLOCK_TRANSCRIPTION_STALL_S', '300'))
    if hard_exit_grace_s is None:
        hard_exit_grace_s = float(os.environ.get('FLOCK_TRANSCRIPTION_HARD_EXIT_S', '30'))
    done = threading.Event()
    lost = threading.Event()
    transcribe_started = [None]

    def gone(seconds=0):
        return lost.wait(seconds) or (stopping is not None and stopping.is_set())

    def _hard_exit_after_grace(reason):
        if hard_exit_grace_s > 0 and not done.wait(hard_exit_grace_s):
            print(f'Transcription worker {reason}; forcing exit after {hard_exit_grace_s}s grace', file=sys.stderr, flush=True)
            if on_hard_exit is not None:
                on_hard_exit(2)
            else:
                os._exit(2)

    def renew():
        last_ok = time.monotonic()
        interval = 5.0
        try:
            while not done.wait(interval):
                now_mono = time.monotonic()
                if stopping is not None and stopping.is_set():
                    lost.set()
                    if transcribe_started[0] is not None:
                        _hard_exit_after_grace('stopping while recognizer active')
                    return
                active_since = transcribe_started[0]
                if active_since is not None and now_mono - active_since >= stall_timeout_s:
                    print('Transcription recognizer stalled; dropping lease and health refresh', file=sys.stderr, flush=True)
                    lost.set()
                    _hard_exit_after_grace('recognizer wedged')
                    return
                try:
                    control.call('heartbeat', fence)
                    last_ok = time.monotonic()
                    interval = 5.0
                    if stats is not None:
                        stats['last_ok_at'] = int(time.time() * 1000)
                        _write_health(health_file, stats)
                except Exception as exc:
                    print(f'Transcription heartbeat error: {type(exc).__name__}', file=sys.stderr, flush=True)
                    if not getattr(exc, 'transient', True) or time.monotonic() - last_ok >= 20.0:
                        lost.set()
                        if transcribe_started[0] is not None:
                            _hard_exit_after_grace('lost its lease while recognizer active')
                        return
                    interval = 2.0
        finally:
            if not done.is_set():
                lost.set()

    renewal = threading.Thread(target=renew, daemon=True)
    renewal.start()
    uploaded = 0
    detector = detector or Detector()
    try:
        incomplete = False
        sources = job.get('sources')
        if not isinstance(sources, list):
            incomplete = True
            sources = []
        for entry in sources:
            if gone():
                return
            if entry.get('complete'):
                continue
            try:
                source = Source.parse(entry)
                response = control.call('source', fence, source=source.source_id)
                pcm = bytes.fromhex(response['pcm'])
                source.check_audio(pcm)
                heard = speech(pcm, detector.voiced)
                transcribed = bool(heard)
                if transcribed:
                    transcribe_started[0] = time.monotonic()
                    try:
                        text = recognizer.transcribe(heard, source.sample_rate, gone)
                        uploaded += len(heard)
                    finally:
                        transcribe_started[0] = None
                else:
                    text = ''
                if lost.is_set():
                    return
                control.call('checkpoint', dict(fence, source=source.source_id, text=text,
                                                transcribed=transcribed, samples=len(heard) // 2))
            except Exception as exc:
                incomplete = True
                if getattr(exc, 'transient', False):
                    break
        if not gone():
            control.call('finish', dict(fence, retry=incomplete))
            if stats is not None:
                if incomplete:
                    stats['failed_jobs'] += 1
                else:
                    stats['completed_jobs'] += 1
    except Exception:
        if not lost.is_set():
            try:
                control.call('finish', dict(fence, retry=True))
            except Exception:
                pass
        if stats is not None:
            stats['failed_jobs'] += 1
        raise
    finally:
        done.set()
        renewal.join()
        detector.close()
        print(json.dumps({'transcriptionUsage': {'run': claim['run'], 'seconds': round(uploaded / 48000)}}), flush=True)


def _wait(stopping, seconds):
    if stopping is not None:
        stopping.wait(seconds)
    else:
        time.sleep(seconds)


def _touch_health(stats, health_file, **updates):
    if stats is not None:
        stats.update(updates)
        _write_health(health_file, stats)


def drain(control, recognizer, *, stats=None, health_file=None, stopping=None,
          empty_polls=1, poll_interval=1.0, error_delay=2.0, max_errors=None):
    """Claim and process queued jobs until empty_polls consecutive empty claims or stopping."""
    empty = 0
    errors = 0
    while stopping is None or not stopping.is_set():
        try:
            claim = control.call('claim', {})
            if stats is not None and stats['last_ok_at'] is None:
                _touch_health(stats, health_file, last_ok_at=int(time.time() * 1000))
                print('Transcription worker ready', flush=True)
            if not claim:
                errors = 0
                _touch_health(stats, health_file, consecutive_errors=0, last_ok_at=int(time.time() * 1000))
                empty += 1
                if empty >= empty_polls:
                    return True
                _wait(stopping, poll_interval)
                continue
            empty = 0
            process(control, recognizer, claim, stats=stats, health_file=health_file, stopping=stopping)
            errors = 0
            _touch_health(stats, health_file, consecutive_errors=0, last_ok_at=int(time.time() * 1000))
        except Exception as exc:
            errors += 1
            if stats is not None:
                _touch_health(stats, health_file, consecutive_errors=stats['consecutive_errors'] + 1)
            print(f'Transcription drain error: {type(exc).__name__}', file=sys.stderr, flush=True)
            if max_errors is not None and errors >= max_errors:
                return False
            _wait(stopping, error_delay)
    return True


def main():
    health_file = os.environ.get('FLOCK_TRANSCRIPTION_HEALTH_FILE')
    if sys.argv[1:2] == ["--check-health"]:
        target = sys.argv[2] if len(sys.argv) > 2 else health_file
        if not target:
            return 1
        ok, _ = check_health(target)
        return 0 if ok else 1
    control = Control(os.environ['FLOCK_TRANSCRIPTION_CONTROL'],
                      Path(os.environ['FLOCK_TRANSCRIPTION_KEY_FILE']).read_text().strip())
    stats = {
        'worker': control.worker,
        'model_ready': False,
        'completed_jobs': 0,
        'failed_jobs': 0,
        'consecutive_errors': 0,
        'last_ok_at': None,
    }
    recognizer = Gateway(os.environ['STT_URL'], os.environ['STT_API_KEY_FILE'],
                         os.environ.get('STT_BATCH_MODEL') or 'morph/transcribe',
                         language=os.environ.get('STT_LANGUAGE', ''))
    stats['model_ready'] = True
    stopping = threading.Event()

    def handle_stop(*_args):
        stopping.set()

    signal.signal(signal.SIGTERM, handle_stop)
    signal.signal(signal.SIGINT, handle_stop)
    if sys.argv[1:] == ["--drain"]:
        return 0 if drain(control, recognizer, stats=stats, health_file=health_file, stopping=stopping,
                          empty_polls=6, poll_interval=1.0, error_delay=2.0, max_errors=3) else 1
    while not stopping.is_set():
        drain(control, recognizer, stats=stats, health_file=health_file, stopping=stopping,
              empty_polls=1, poll_interval=1.0, error_delay=2.0, max_errors=None)
        stopping.wait(1)
    return 0


if __name__ == '__main__':
    sys.exit(main())
