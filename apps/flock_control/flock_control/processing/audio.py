"""Capture audio held as Opus between the gateway and the transcription worker.

Raw 24 kHz audio is 48 kB/s for every unmuted participant, speaking or not. The
gateway encodes each segment as Ogg Opus, about 4 kB/s, when control says it
can decode. Control decodes a segment once on arrival, to check it and to fix
the digest and size the worker verifies, and again whenever a worker reads it.
Decoding is deterministic for one ffmpeg build.
"""
import os
import shutil
import subprocess
import threading
import time
from pathlib import Path

RATE = 24_000
TOLERANCE_SAMPLES = RATE // 50
TIMEOUT_SECONDS = 15


class Undecodable(Exception):
    """The segment is not Opus audio of the stated length."""


def ffmpeg():
    local = Path(__file__).resolve().parents[4] / '.dev' / 'captions' / 'bin' / 'ffmpeg'
    return os.environ.get('FFMPEG_PATH') or (str(local) if local.exists() else shutil.which('ffmpeg'))


def available():
    path = ffmpeg()
    return bool(path) and os.access(path, os.X_OK)


def decode(opus: bytes, samples: int) -> bytes:
    """The segment as 24 kHz mono s16le, exactly `samples` long."""
    path = ffmpeg()
    if not path:
        raise OSError('ffmpeg is unavailable')
    max_bytes = 2 * (samples + TOLERANCE_SAMPLES) + 2
    max_seconds = f'{(samples + TOLERANCE_SAMPLES) / RATE + 0.25:.3f}'
    proc = subprocess.Popen(
        [path, '-nostdin', '-v', 'error', '-f', 'ogg', '-i', 'pipe:0',
         '-t', max_seconds, '-f', 's16le', '-ar', str(RATE), '-ac', '1', 'pipe:1'],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    )
    timed_out = threading.Event()
    deadline = time.monotonic() + TIMEOUT_SECONDS
    timer = threading.Timer(TIMEOUT_SECONDS, lambda: (timed_out.set(), proc.kill()))
    def _feed():
        try:
            proc.stdin.write(opus); proc.stdin.close()
        except OSError:
            pass
    feeder = threading.Thread(target=_feed, daemon=True)
    timer.start(); feeder.start()
    chunks, total = [], 0
    try:
        while chunk := proc.stdout.read(min(65536, max_bytes + 1 - total)):
            chunks.append(chunk); total += len(chunk)
            if total > max_bytes:
                proc.kill(); break
        proc.wait(timeout=max(0.1, deadline - time.monotonic()))
    except subprocess.TimeoutExpired:
        proc.kill(); proc.wait()
        raise subprocess.TimeoutExpired(proc.args, TIMEOUT_SECONDS) from None
    finally:
        timer.cancel(); proc.stdout.close(); feeder.join(timeout=1)
    if timed_out.is_set():
        raise subprocess.TimeoutExpired(proc.args, TIMEOUT_SECONDS)
    if total > max_bytes or proc.returncode != 0:
        raise Undecodable()
    pcm = b''.join(chunks)
    if abs(len(pcm) // 2 - samples) > TOLERANCE_SAMPLES:
        raise Undecodable()
    return pcm[:2 * samples].ljust(2 * samples, b'\0')
