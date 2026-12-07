#!/usr/bin/env python3
"""Copy read-only Suite source and overlay ONLY verified patch postimages.
No checkout, configuration, secrets, dependencies or build outputs are copied.
Then place reviewed packs and run a frozen full dependency install/build.
"""
import argparse
import hashlib
import json
import pathlib
import shutil
import subprocess

ROOT = pathlib.Path(__file__).resolve().parents[3]

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('suite', type=pathlib.Path)
    parser.add_argument('--destination', default='full-reproduced')
    args = parser.parse_args()
    if pathlib.Path(args.destination).name != args.destination: raise SystemExit('Use a simple destination name')
    source = args.suite.resolve()
    base = ROOT / '.dev/suite-adapter'
    dest = base / args.destination
    if dest.exists(): raise SystemExit('Destination must be absent')
    manifest = json.loads((ROOT / 'tests/fixtures/suite-adapter/suite-internal-adapter-baseline.json').read_text())
    for name, expected in manifest['files'].items():
        file = source / name
        if expected is None:
            if file.exists() or file.is_symlink(): raise SystemExit('New source path exists: '+name)
        elif file.is_symlink() or hashlib.sha256(file.read_bytes()).hexdigest() != expected:
            raise SystemExit('Baseline changed: '+name)
    names = subprocess.check_output(['git','-C',str(source),'ls-files','-c','-o','--exclude-standard','-z']).decode().split('\0')
    for name in set(names):
        parts = pathlib.Path(name).parts
        if not parts or (parts[0] not in ('suite','frontend','realtime') and name not in ('package.json','yarn.lock','pyproject.toml','README.md','license.txt')): continue
        if any(p in parts for p in ('node_modules','.git','.dev','secrets','private','dist','__pycache__')): continue
        if pathlib.Path(name).name.startswith('.env') or pathlib.Path(name).name in ('credentials.json','site_config.json'): continue
        file = source / name
        if not file.is_file() or file.is_symlink(): continue
        target = dest / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(file,target)
    for name, expected in manifest['result_sha256'].items():
        file = base / 'verified' / name
        if hashlib.sha256(file.read_bytes()).hexdigest() != expected: raise SystemExit('Postimage differs: '+name)
        target = dest / name
        target.parent.mkdir(parents=True,exist_ok=True)
        shutil.copyfile(file,target)
    packs = dest / '.dev/finch-sdk'
    packs.mkdir(parents=True)
    for name in ('finch-core-0.1.0.tgz','finch-vue-0.1.0.tgz'):
        shutil.copyfile(base/'verified/.dev/finch-sdk'/name,packs/name)
    subprocess.run(['yarn','install','--frozen-lockfile','--ignore-scripts','--non-interactive'],cwd=dest,check=True)
    subprocess.run(['yarn','build'],cwd=dest,check=True)

if __name__ == '__main__': main()
