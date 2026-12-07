"""Freeze matching framework manifests and files inside the owned local pilot."""
import json
import os
import pathlib
import shutil
import subprocess
import uuid

ROOT = pathlib.Path(__file__).resolve().parents[1]

def validate(directory, manifests):
    combined = {}
    for raw in manifests.values(): combined.update(json.loads(raw))
    if not {'website.bundle.css','login.bundle.css','frappe-web.bundle.js','file_uploader.bundle.js'}.issubset(combined):
        raise RuntimeError('Login framework bundles are incomplete')
    for raw in manifests.values():
        for path in json.loads(raw).values():
            if not isinstance(path, str) or not path.startswith('/assets/frappe/'):
                continue
            relative = pathlib.PurePosixPath(path.removeprefix('/assets/frappe/'))
            if '..' in relative.parts or not (directory / relative).is_file():
                raise RuntimeError('Framework manifest references missing asset: ' + path)

def ensure_framework_assets(base):
    assets = base / 'bench/sites/assets'
    link = assets / 'frappe'
    names = ('assets.json', 'assets-rtl.json')
    snapshots = base / 'asset-snapshots'
    if link.is_symlink() and link.resolve().is_relative_to(snapshots.resolve()):
        try:
            validate(link.resolve(), {name: (assets / name).read_bytes() for name in names})
            return
        except RuntimeError:
            pass
    if link.exists() and not link.is_symlink():
        raise RuntimeError('Refusing to replace an unowned framework asset directory')
    framework = base / 'framework-build'
    revision = '1bb71e74436a8837b861082cd1b0a6e2901b496d'
    app = framework / 'apps/frappe'
    if not (framework / 'source-revision').exists():
        app.mkdir(parents=True)
        with subprocess.Popen(['git', '-C', str(ROOT / '.dev/control-bench/apps/frappe'), 'archive', revision], stdout=subprocess.PIPE) as archive:
            subprocess.run(['tar', 'xf', '-', '-C', str(app)], stdin=archive.stdout, check=True)
            if archive.wait(): raise RuntimeError('Pinned framework archive failed')
        (framework / 'sites/assets').mkdir(parents=True)
        (framework / 'sites/apps.txt').write_text('frappe\n')
        (framework / 'source-revision').write_text(revision)
    if (framework / 'source-revision').read_text().strip() != revision:
        raise RuntimeError('Owned framework asset revision mismatch')
    manifest = framework / 'sites/assets/assets.json'
    if not manifest.exists() or 'file_uploader.bundle.js' not in json.loads(manifest.read_bytes()):
        with (base / 'framework-assets-install.log').open('w') as log:
            subprocess.run(['yarn', 'install', '--frozen-lockfile', '--ignore-scripts', '--non-interactive'], cwd=app, stdout=log, stderr=subprocess.STDOUT, check=True)
        with (base / 'framework-assets-build.log').open('w') as log:
            subprocess.run(['node', 'esbuild', '--files', 'frappe/frappe-web.bundle.js,frappe/file_uploader.bundle.js,frappe/website.bundle.scss,frappe/login.bundle.scss', '--production'], cwd=app, stdout=log, stderr=subprocess.STDOUT, check=True)
    manifests = {name: (framework / 'sites/assets' / name).read_bytes() for name in names}
    snapshot = snapshots / uuid.uuid4().hex
    snapshot.mkdir(parents=True, mode=0o700)
    destination = snapshot / 'frappe'
    shutil.copytree(framework / 'apps/frappe/frappe/public', destination)
    shutil.copytree(framework / 'sites/assets/frappe', destination, dirs_exist_ok=True)
    validate(destination, manifests)
    if any((framework / 'sites/assets' / name).read_bytes() != raw for name, raw in manifests.items()):
        raise RuntimeError('Framework assets changed during copy; retry snapshot')
    for name, raw in manifests.items():
        (snapshot / name).write_bytes(raw)
    pending = assets / ('.frappe-' + uuid.uuid4().hex)
    pending.symlink_to(destination, target_is_directory=True)
    os.replace(pending, link)
    for name, raw in manifests.items():
        pending = assets / ('.' + name + '-' + uuid.uuid4().hex)
        pending.write_bytes(raw)
        os.replace(pending, assets / name)

if __name__ == '__main__':
    ensure_framework_assets(ROOT / '.dev/suite-pilot')
    print('Owned framework asset snapshot is consistent')
