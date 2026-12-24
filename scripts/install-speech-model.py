#!/usr/bin/env python3
"""Install the speech model that FLOCK_LOCAL_SPEECH uses into a directory; verify the archive first."""
import hashlib
import os
import shutil
import sys
import tarfile
import tempfile
import urllib.request
from pathlib import Path

NAME = 'sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8'
URL = f'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/{NAME}.tar.bz2'
SHA256 = 'daf34ca320386195087cf4a8fe1080b50cc3da2a5648a6a06291f69be5ca18e8'
FILES = ('encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt', 'README.md')


def install(target, url=URL, digest=SHA256):
    target = Path(target)
    marker = target / 'sha256'
    if marker.is_file() and marker.read_text() == digest:
        print('Speech model verified')
        return
    target.parent.mkdir(parents=True, exist_ok=True)
    stage = Path(tempfile.mkdtemp(prefix='.speech-', dir=target.parent))
    try:
        archive, seen = stage / 'archive', hashlib.sha256()
        with urllib.request.urlopen(url, timeout=60) as response, archive.open('wb') as out:
            while chunk := response.read(1 << 20):
                seen.update(chunk)
                out.write(chunk)
        if seen.hexdigest() != digest:
            raise ValueError('Speech model checksum mismatch')
        model = stage / 'model'
        model.mkdir()
        with tarfile.open(archive, 'r|bz2') as bundle:
            for member in bundle:
                name = member.name.removeprefix(f'{NAME}/')
                if name in FILES and member.isfile():
                    with bundle.extractfile(member) as source, (model / name).open('wb') as out:
                        shutil.copyfileobj(source, out)
        if missing := [name for name in FILES if not (model / name).is_file()]:
            raise ValueError(f'Speech model lacks {", ".join(missing)}')
        (model / 'sha256').write_text(digest)
        if target.exists():
            os.rename(target, stage / 'old')
        os.rename(model, target)
    finally:
        shutil.rmtree(stage)
    print('Speech model installed')


if __name__ == '__main__':
    if len(sys.argv) != 2:
        raise SystemExit('Usage: install-speech-model.py <directory>')
    install(sys.argv[1])
