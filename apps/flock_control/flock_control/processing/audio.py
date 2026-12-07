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
    try:
        pcm = subprocess.run(
            [path, '-nostdin', '-v', 'error', '-f', 'ogg', '-i', 'pipe:0',
             '-f', 's16le', '-ar', str(RATE), '-ac', '1', 'pipe:1'],
            input=opus, capture_output=True, timeout=TIMEOUT_SECONDS, check=True).stdout
    except subprocess.CalledProcessError as error:
        raise Undecodable() from error
    if abs(len(pcm) // 2 - samples) > TOLERANCE_SAMPLES:
        raise Undecodable()
    return pcm[:2 * samples].ljust(2 * samples, b'\0')
