#!/usr/bin/env python3
"""Build and install local SDK packs in the verified fixture, never the Suite source.
Requires the exact Suite dependency installation for Frappe UI, Vite and Vitest.
"""
import argparse
import hashlib
import json
import pathlib
import subprocess
import shutil

ROOT=pathlib.Path(__file__).resolve().parents[3]
FIXTURE=ROOT/'.dev/suite-adapter/verified'

def run(*args,cwd=ROOT):subprocess.run(list(map(str,args)),cwd=cwd,check=True)
def main():
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('suite',type=pathlib.Path);args=parser.parse_args()
    source=args.suite.resolve()
    if not FIXTURE.is_dir():raise SystemExit('Run verify_patch.py first')
    run('git','diff','--exit-code','875e9cc','--','packages/core','packages/vue')
    run('yarn','build')
    packs=FIXTURE/'.dev/finch-sdk';packs.mkdir(parents=True,exist_ok=True)
    for package in ('core','vue'):run('npm','pack','./packages/'+package,'--pack-destination',packs)
    expected={'finch-core-0.1.0.tgz':'385d866c8c3d7b1f5001bbf4211d258feb8e5c525b4d83a7522e19d5ee5ce990','finch-vue-0.1.0.tgz':'70a5205d56e6e94f06998cf384b18cc4938e8e5fd2ef6b6ffd0cb45f7998bb3b'}
    for name,digest in expected.items():
        if hashlib.sha256((packs/name).read_bytes()).hexdigest()!=digest:raise SystemExit('Pack differs from reviewed source: '+name)
    runtime=FIXTURE.parent/'sdk-runtime';runtime.mkdir(exist_ok=True)
    (runtime/'package.json').write_text('{"private":true}')
    run('npm','install','--prefix',runtime,'--no-save','--workspaces=false','--package-lock=false','--ignore-scripts',*[packs/name for name in expected],'vue@3.5.39')
    modules=FIXTURE/'node_modules'
    if modules.exists() and not modules.is_symlink():shutil.rmtree(modules)
    if not modules.exists():modules.symlink_to(runtime/'node_modules',target_is_directory=True)
    for name in ('vitest','frappe-ui','vue-router'):
        link=FIXTURE/'node_modules'/name
        if not link.exists():link.symlink_to(source/'node_modules'/name,target_is_directory=True)
    config=FIXTURE.parent/'verify-vitest.config.mjs'
    config.write_text("export default {test:{environment:'node',include:['frontend/src/apps/meet/internal/activation.test.ts']}}\n")
    run(source/'node_modules/.bin/vitest','run','--root',FIXTURE,'--config',config)
    plugin=(source/'node_modules/@vitejs/plugin-vue/dist/index.mjs').as_uri()
    config=FIXTURE.parent/'verify-vite.config.mjs'
    config.write_text('import vue from '+json.dumps(plugin)+"\nexport default {plugins:[vue()],resolve:{dedupe:['vue']},build:{outDir:'../verified-page-dist',lib:{entry:'frontend/src/apps/meet/pages/InternalSDK.vue',formats:['es'],fileName:'internal-sdk'},rollupOptions:{external:['vue','vue-router','frappe-ui']}}}\n")
    run(source/'node_modules/.bin/vite','build',FIXTURE,'--config',config)
if __name__=='__main__':main()
