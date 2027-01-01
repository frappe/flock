#!/usr/bin/env python3
import json
import os
import shutil
import struct
import subprocess
import sys
from pathlib import Path


def find_ffmpeg():
    for candidate in (
        os.environ.get('FFMPEG_PATH'),
        str(Path.cwd() / '.dev/captions/bin/ffmpeg'),
        shutil.which('ffmpeg'),
    ):
        if candidate and Path(candidate).is_file():
            return candidate
    raise RuntimeError('ffmpeg not found; install ffmpeg or set FFMPEG_PATH')


def write_frames(path: Path, packets: list[bytes]):
    if not packets:
        raise RuntimeError(f'No encoded frames produced for {path}')
    with path.open('wb') as out:
        for pkt in packets:
            out.write(struct.pack('>I', len(pkt)))
            out.write(pkt)


def parse_ivf(data: bytes) -> list[bytes]:
    if len(data) < 32 or data[:4] != b'DKIF':
        raise ValueError('Invalid IVF stream from ffmpeg')
    offset = 32
    frames = []
    while offset + 12 <= len(data):
        size = struct.unpack_from('<I', data, offset)[0]
        offset += 12
        if offset + size > len(data):
            break
        frames.append(data[offset:offset + size])
        offset += size
    return frames


def parse_ogg_opus(data: bytes) -> list[bytes]:
    offset = 0
    packets = []
    current = bytearray()
    while offset + 27 <= len(data):
        if data[offset:offset + 4] != b'OggS':
            raise ValueError(f'Invalid Ogg page sync at {offset}')
        num_segments = data[offset + 26]
        lacing_start = offset + 27
        lacing = data[lacing_start:lacing_start + num_segments]
        pos = lacing_start + num_segments
        for seg_len in lacing:
            current.extend(data[pos:pos + seg_len])
            pos += seg_len
            if seg_len < 255:
                packets.append(bytes(current))
                current.clear()
        offset = pos
    return [p for p in packets if not p.startswith((b'OpusHead', b'OpusTags')) and len(p) > 0]


def existing_inputs_valid(manifest: Path) -> bool:
    if not manifest.is_file():
        return False
    try:
        data = json.loads(manifest.read_text(encoding='utf-8'))
        for key in ('q', 'h', 'f', 'screen', 'audio'):
            p = Path(data[key])
            if not p.is_file() or p.stat().st_size == 0:
                return False
        return True
    except (OSError, ValueError, KeyError, TypeError):
        return False


def main():
    root = Path(sys.argv[1]) if len(sys.argv) > 1 else Path('.dev/scale-batch-6')
    manifest = root / 'inputs.json'
    if existing_inputs_valid(manifest):
        print(f'Scale inputs already present at {manifest}')
        return 0
    ffmpeg = find_ffmpeg()
    out_dir = root / 'generated'
    out_dir.mkdir(parents=True, exist_ok=True)
    inputs = {}
    specs = [
        ('q', 320, 180, 30, '150k'),
        ('h', 640, 360, 30, '400k'),
        ('f', 1280, 720, 30, '900k'),
        ('screen', 1920, 1080, 15, '1200k'),
    ]
    for key, w, h, fps, bitrate in specs:
        proc = subprocess.run(
            [
                ffmpeg, '-hide_banner', '-v', 'error',
                '-f', 'lavfi', '-i', f'testsrc=duration=2:size={w}x{h}:rate={fps}',
                '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8',
                '-b:v', bitrate, '-g', str(fps), '-keyint_min', str(fps),
                '-f', 'ivf', 'pipe:1',
            ],
            check=True,
            capture_output=True,
        )
        frames = parse_ivf(proc.stdout)
        target = out_dir / f'{key}.frames'
        write_frames(target, frames)
        inputs[key] = str(target)
        print(f'Generated {key}: {len(frames)} VP8 frames ({w}x{h}@{fps}) -> {target}')

    audio_proc = subprocess.run(
        [
            ffmpeg, '-hide_banner', '-v', 'error',
            '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=2',
            '-ac', '2', '-c:a', 'libopus', '-b:a', '32k', '-frame_duration', '20',
            '-f', 'ogg', 'pipe:1',
        ],
        check=True,
        capture_output=True,
    )
    opus_packets = parse_ogg_opus(audio_proc.stdout)
    audio_target = out_dir / 'audio.frames'
    write_frames(audio_target, opus_packets)
    inputs['audio'] = str(audio_target)
    print(f'Generated audio: {len(opus_packets)} Opus packets (48kHz/20ms) -> {audio_target}')

    manifest.write_text(json.dumps(inputs, indent=2) + '\n', encoding='utf-8')
    print(f'Wrote {manifest}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
