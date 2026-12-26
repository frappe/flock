"""Asks the caption workers' speech detector which parts of a source are speech."""

import os
import shutil
import struct
import subprocess
import sys
from pathlib import Path
from threading import Timer

ROOT = Path(__file__).resolve().parents[2]
FRAME_BYTES = 1920
SPEECH = ord('3')


class Detector:
    """One Node process for one job. Once it fails, every later answer is None and loudness decides alone."""

    def __init__(self, command=None, timeout=20):
        self.command, self.timeout = command, timeout
        self.process = None
        self.failed = False

    def voiced(self, pcm):
        """Whether each 40 ms holds speech, or None when the detector cannot say."""
        if self.failed:
            return None
        try:
            answer = self._ask(pcm)
            if len(answer) != -(-len(pcm) // FRAME_BYTES) + 1:
                raise ValueError('unexpected answer')
        except (OSError, ValueError) as error:
            print(f'Speech detector failed ({type(error).__name__}); sending everything loud enough', file=sys.stderr, flush=True)
            self.failed = True
            self.close()
            return None
        return [mark >= SPEECH for mark in answer[:-1]]

    def _ask(self, pcm):
        if self.process is None:
            node = os.environ.get('FLOCK_NODE') or shutil.which('node') or 'node'
            self.process = subprocess.Popen(
                self.command or [node, 'packages/live-speech/dist/detect.js'],
                cwd=ROOT, env={'PATH': os.environ.get('PATH', os.defpath)},
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        limit = Timer(self.timeout, self.process.kill)
        limit.daemon = True
        limit.start()
        try:
            self.process.stdin.write(struct.pack('<I', len(pcm)) + pcm)
            self.process.stdin.flush()
            return self.process.stdout.readline()
        finally:
            limit.cancel()

    def close(self):
        process, self.process = self.process, None
        if process is None:
            return
        process.kill()
        process.wait()
        process.stdout.close()
        try:
            process.stdin.close()
        except OSError:
            pass
