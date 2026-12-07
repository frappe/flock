import ctypes
import json
from pathlib import Path
import math
import struct
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
PYTHON = ROOT / '.dev/control-bench/env/bin/python'
opus = ROOT / '.dev/browser-deps/pulse-deps/root/usr/lib/x86_64-linux-gnu/libopus.so.0'
LIB = ctypes.CDLL(str(opus) if opus.is_file() else 'libopus.so.0')
LIB.opus_encoder_create.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.POINTER(ctypes.c_int)]
LIB.opus_encoder_create.restype = ctypes.c_void_p
LIB.opus_encode_float.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_float), ctypes.c_int, ctypes.POINTER(ctypes.c_ubyte), ctypes.c_int]
LIB.opus_encoder_destroy.argtypes = [ctypes.c_void_p]

class Decoder(unittest.TestCase):
    def test_decodes_tone_and_rejects_silent_packets(self):
        for amplitude, tail, retired, expected in [(0.2, False, False, 0), (0.0, False, False, 1), (0.2, True, False, 1), (0.2, True, True, 0), (0.0, True, True, 1)]:
            with tempfile.TemporaryDirectory(dir=ROOT / '.dev', prefix='group-decode-test-') as tmp:
                error = ctypes.c_int()
                encoder = LIB.opus_encoder_create(48000, 2, 2049, ctypes.byref(error))
                self.assertEqual(error.value, 0)
                try:
                    with (Path(tmp) / 'audio-tone.frames').open('wb') as output:
                        for frame in range(100 if tail else 50):
                            pcm = (ctypes.c_float * 1920)(*[(amplitude if frame < 50 else 0.0) * math.sin(2 * math.pi * 440 * (frame * 960 + i // 2) / 48000) for i in range(1920)])
                            packet = (ctypes.c_ubyte * 4096)()
                            count = LIB.opus_encode_float(encoder, pcm, 960, packet, len(packet))
                            self.assertGreater(count, 0)
                            output.write(struct.pack('>I', count) + bytes(packet[:count]))
                finally:
                    LIB.opus_encoder_destroy(encoder)
                result = subprocess.run([str(PYTHON), str(ROOT / 'scripts/verify-group-captures.py'), '--directory', tmp, '--expected-audio', '1'] + (['--retired-audio', 'tone'] if retired else []), capture_output=True, text=True)
                self.assertEqual(result.returncode, expected, result.stdout + result.stderr)
                if expected == 0:
                    data = json.loads(result.stdout)
                    self.assertGreater(min(data['audio'][0]['rms']), 0.05)
                else:
                    self.assertIn('silent', result.stdout + result.stderr)

    def test_decodes_moving_video_and_rejects_repeated_keyframes(self):
        ivf = subprocess.check_output([
            ROOT / '.dev/captions/bin/ffmpeg', '-v', 'error', '-f', 'lavfi', '-i',
            'testsrc2=size=160x120:rate=30', '-frames:v', '40', '-c:v', 'libvpx',
            '-f', 'ivf', 'pipe:1',
        ])
        offset = 32
        frames = []
        while offset < len(ivf):
            length, = struct.unpack_from('<I', ivf, offset)
            offset += 12
            frames.append(struct.pack('>I', length) + ivf[offset:offset + length])
            offset += length
        data = b''.join(frames)
        size, = struct.unpack('>I', data[:4])
        frozen = data[:4 + size] * 30
        for content, expected in [(data, 0), (frozen, 1)]:
            with tempfile.TemporaryDirectory(dir=ROOT / '.dev', prefix='group-decode-test-') as tmp:
                (Path(tmp) / 'video-camera.frames').write_bytes(content)
                result = subprocess.run([str(PYTHON), str(ROOT / 'scripts/verify-group-captures.py'), '--directory', tmp, '--expected-audio', '0', '--expected-video', '1'], capture_output=True, text=True)
                self.assertEqual(result.returncode, expected, result.stdout + result.stderr)
                if expected == 0:
                    self.assertGreater(json.loads(result.stdout)['video'][0]['uniqueTailFrames'], 1)
                else:
                    self.assertIn('frozen', result.stdout + result.stderr)

if __name__ == '__main__':
    unittest.main()
