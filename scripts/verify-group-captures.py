#!/usr/bin/env python3
"""Decode native receiver captures; encoded progression alone cannot pass."""
import argparse
import ctypes
import hashlib
import importlib
import json
import math
from pathlib import Path
import struct
import sys
import tempfile
from collections import deque

ROOT = Path(__file__).resolve().parent.parent


def frames(path):
    data = path.read_bytes()
    offset = 0
    while offset < len(data):
        if offset + 4 > len(data):
            raise ValueError('truncated frame length')
        size, = struct.unpack_from('>I', data, offset)
        offset += 4
        if not 0 < size <= 8 * 1024 * 1024 or offset + size > len(data):
            raise ValueError('truncated or invalid frame')
        yield data[offset:offset + size]
        offset += size


def audio(path, retired=False):
    opus = ROOT / '.dev/browser-deps/pulse-deps/root/usr/lib/x86_64-linux-gnu/libopus.so.0'
    library = ctypes.CDLL(str(opus) if opus.is_file() else 'libopus.so.0')
    library.opus_decoder_create.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.POINTER(ctypes.c_int)]
    library.opus_decoder_create.restype = ctypes.c_void_p
    library.opus_decode_float.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int, ctypes.POINTER(ctypes.c_float), ctypes.c_int, ctypes.c_int]
    library.opus_decoder_destroy.argtypes = [ctypes.c_void_p]
    error = ctypes.c_int()
    decoder = library.opus_decoder_create(48000, 2, ctypes.byref(error))
    if not decoder or error.value:
        raise ValueError('cannot create Opus decoder')
    pcm = (ctypes.c_float * (5760 * 2))()
    chunks, total, packets, energy, samples = [], 0.0, 0, 0.0, 0
    try:
        for packet in frames(path):
            size = library.opus_decode_float(decoder, packet, len(packet), pcm, 5760, 0)
            if size <= 0:
                raise ValueError('Opus decode rejected packet')
            packets += 1
            for value in pcm[:size * 2]:
                if not math.isfinite(value):
                    raise ValueError('nonfinite decoded sample')
                energy += value * value
                total += value * value
                samples += 1
                if samples % 9600 == 0:
                    chunks.append(math.sqrt(energy / 9600))
                    energy = 0.0
    finally:
        library.opus_decoder_destroy(decoder)
    windows = [chunks[i:i + 5] for i in range(len(chunks) - 4)] if retired else [chunks[-5:]]
    audible = [window for window in windows if len(window) == 5 and min(window) > 0.005]
    if not audible:
        raise ValueError(f'silent or insufficient decoded audio: {path.name}')
    return dict(file=path.name, packets=packets, samples=samples, energy=total, retired=retired, rms=max(audible, key=min), tailRms=chunks[-5:])



def video(path):
    cv2 = importlib.import_module('cv2')
    packets = list(frames(path))
    if not packets or len(packets[0]) < 10 or packets[0][3:6] != b'\x9d\x01\x2a':
        raise ValueError('video must start at a complete VP8 keyframe')
    width = int.from_bytes(packets[0][6:8], 'little') & 16383
    height = int.from_bytes(packets[0][8:10], 'little') & 16383
    with tempfile.TemporaryDirectory(dir=ROOT / '.dev', prefix='group-video-decode-') as tmp:
        ivf = Path(tmp) / 'received.ivf'
        with ivf.open('wb') as output:
            output.write(struct.pack('<4sHH4sHHIIII', b'DKIF', 0, 32, b'VP80', width, height, 30, 1, len(packets), 0))
            for index, packet in enumerate(packets):
                output.write(struct.pack('<IQ', len(packet), index) + packet)
        decoder = cv2.VideoCapture(str(ivf))
        tail, decoded, sizes = deque(maxlen=30), 0, set()
        try:
            while True:
                ok, image = decoder.read()
                if not ok:
                    break
                decoded += 1
                sizes.add((image.shape[1], image.shape[0]))
                tail.append(hashlib.sha256(cv2.resize(image, (64, 36)).tobytes()).hexdigest())
        finally:
            decoder.release()
    if decoded < 10 or len(set(tail)) < 2:
        raise ValueError(f'frozen or insufficient decoded video: {path.name}')
    return dict(file=path.name, encodedFrames=len(packets), decodedFrames=decoded, dimensions=sorted(sizes), uniqueTailFrames=len(set(tail)))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--directory', type=Path, required=True)
    parser.add_argument('--expected-audio', type=int, required=True)
    parser.add_argument('--expected-video', type=int, default=0)
    parser.add_argument('--retired-audio', action='append', default=[], help='producer deselected during the capture; require an audible window before retirement')
    args = parser.parse_args()
    paths = sorted(args.directory.glob('audio-*.frames'))
    if len(paths) != args.expected_audio:
        raise ValueError(f'expected {args.expected_audio} audio captures, got {len(paths)}')
    videos = sorted(args.directory.glob('video-*.frames'))
    if len(videos) != args.expected_video:
        raise ValueError(f'expected {args.expected_video} video captures, got {len(videos)}')
    print(json.dumps(dict(audio=[audio(path, path.name[6:-7] in args.retired_audio) for path in paths], video=[video(path) for path in videos])))


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
