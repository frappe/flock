#!/usr/bin/env python3
"""Verify exact dirty-source baseline and apply ONLY to an ignored source fixture.
Never applies to the supplied Suite source. No Git checkout/worktree is created.
"""
import argparse
import hashlib
import json
import pathlib
import shutil
import subprocess

ROOT = pathlib.Path(__file__).resolve().parents[3]
MANIFEST = ROOT / 'tests/fixtures/suite-adapter/suite-internal-adapter-baseline.json'
def sha(path): return hashlib.sha256(path.read_bytes()).hexdigest()

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('suite',type=pathlib.Path,help='read-only exact Suite source baseline')
    args=parser.parse_args();source=args.suite.resolve()
    manifest=json.loads(MANIFEST.read_text())
    patch=ROOT/'tests/fixtures/suite-adapter/suite-internal-adapter.patch'
    if sha(patch)!=manifest['patch_sha256']:raise SystemExit('Patch hash mismatch')
    for name,expected in manifest['files'].items():
        file=source/name
        if expected is None:
            if file.exists() or file.is_symlink():raise SystemExit('New path must be absent: '+name)
        elif file.is_symlink() or not file.is_file() or sha(file)!=expected:
            raise SystemExit('Baseline hash mismatch: '+name)
    fixture=ROOT/'.dev/suite-adapter/verified'
    if fixture.exists():raise SystemExit('Fixture already exists; choose a fresh run by removing only this owned fixture: '+str(fixture))
    fixture.mkdir(parents=True)
    for name,expected in manifest['files'].items():
        if expected is not None:
            target=fixture/name;target.parent.mkdir(parents=True,exist_ok=True);shutil.copyfile(source/name,target)
    for check in (True,False):
        command=['git','apply','--unsafe-paths','--directory='+str(fixture)]
        if check:command+=['--check']
        subprocess.run([*command, str(patch)],cwd=ROOT,check=True)
    for name,expected in manifest['result_sha256'].items():
        if sha(fixture/name)!=expected:raise SystemExit('Patched output mismatch: '+name)
    print('Exact baseline verified; patch check and application passed in '+str(fixture))
if __name__=='__main__':main()
