#!/usr/bin/env python3
from pathlib import Path
import difflib
import hashlib
import json
root = Path(__file__).resolve().parent.parent
manifest_path = root / 'tests/fixtures/suite-adapter/suite-everyday-adapter-baseline.json'
manifest = json.loads(manifest_path.read_text())
baseline = root / '.dev/suite-adapter/everyday-application-65cc8dc980314d58b450470245570706'
source = root / '.dev/suite-pilot/source'
track = 'frontend/src/apps/meet/components/InternalSDKTrack.vue'
if track not in manifest['files']:
    manifest['files'][track] = hashlib.sha256((root/'.dev/suite-adapter/full-source'/track).read_bytes()).hexdigest()
routes = 'frontend/src/apps/meet/routes.ts'
if routes not in manifest['files']:
    manifest['files'][routes] = hashlib.sha256((root/'.dev/suite-adapter/full-source'/routes).read_bytes()).hexdigest()
for name in ('suite/meet/api/internal_sdk.py', 'suite/meet/guest_access.py', 'suite/meet/doctype/meet_room/meet_room.py', 'suite/www/suite.py'):
    if name not in manifest['files']:
        manifest['files'][name] = hashlib.sha256((root/'.dev/suite-adapter/full-source'/name).read_bytes()).hexdigest()
patch = ''
for name, expected in sorted(manifest['files'].items()):
    original = baseline/name
    if not original.exists():
        original = root/'.dev/suite-adapter/full-source'/name
    before = original.read_bytes()
    assert hashlib.sha256(before).hexdigest() == expected, name
    after = (source/name).read_bytes()
    patch += ''.join(difflib.unified_diff(before.decode().splitlines(True), after.decode().splitlines(True), fromfile='a/'+name,tofile='b/'+name))
    manifest['result_sha256'][name] = hashlib.sha256(after).hexdigest()
data = patch.encode()
(root/'tests/fixtures/suite-adapter/suite-everyday-adapter.patch').write_bytes(data)
manifest['patch_sha256'] = hashlib.sha256(data).hexdigest()
manifest_path.write_text(json.dumps(manifest,indent=2)+'\n')
