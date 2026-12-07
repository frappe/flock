"""Remove only credential-proven, inactive Node fixtures with no pending usage."""
import json
import os
import re
import shutil
import time
from pathlib import Path
import frappe
from flock_control.benchmark_cleanup import pending_projects, delete_project_rows
from flock_control.authority.operations import lock
import hashlib
import fcntl


def cleanup(directory, root, live_paths, parent=False):
    directory=Path(directory)
    if directory.is_symlink() or directory.parent != root or not re.fullmatch('[0-9a-f]{12}',directory.name):
        raise ValueError('not_a_node_fixture')
    if str(directory) in live_paths:return 'live'
    owner=directory/'owner.pid'
    if owner.exists():
        pid=int(owner.read_text())
        try:os.kill(pid,0)
        except ProcessLookupError:pass
        else:
            if not (parent and pid==os.getppid()):return 'live'
    elif time.time()-directory.stat().st_mtime < 3600:return 'recent_legacy'
    projects=json.loads((directory/'credentials.json').read_text())['projects']
    if len(projects)!=2 or any(not re.fullmatch(r'nt-[a-zA-Z0-9_-]+-'+directory.name+r'-[ab]',p['id']) for p in projects):
        raise ValueError('not_a_node_fixture')
    if pending_projects(directory):return 'pending'
    tables=[r[0] for r in frappe.db.sql("select table_name from information_schema.columns where table_schema=database() and column_name='project'")]
    existing=[]
    for p in projects:
        project=p['id']
        if not frappe.db.exists('Project',project):
            # Bootstrap may have died before Project creation. Only remove its
            # files if there are no orphaned project rows in any owned table.
            for table in tables:
                quoted='`'+table.replace('`','``')+'`'
                if frappe.db.sql(f'SELECT 1 FROM {quoted} WHERE project=%s LIMIT 1',project):return 'orphan_rows'
            continue
        lock(project);existing.append(project)
        if frappe.db.exists('Site Project',dict(project=project)):return 'bound'
        credentials=frappe.get_all('Backend Credential',filters=dict(project=project),pluck='name')
        if credentials and credentials!=[hashlib.sha256(p['secret'].encode()).hexdigest()]:return 'credential_mismatch'
    for project in existing:delete_project_rows(project,tables)
    frappe.db.commit()
    shutil.rmtree(directory)
    return 'removed'


def run():
    import argparse
    parser=argparse.ArgumentParser();parser.add_argument('--directory');args=parser.parse_args()
    repo=Path(__file__).resolve().parents[3];root=repo/'.dev/node-control'
    # Legacy fixtures have no owner marker. Protect every live process referring
    # to a directory, without logging command lines or environment secrets.
    live_paths=set()
    for proc in Path('/proc').iterdir():
        if not proc.name.isdigit() or int(proc.name) in (os.getpid(),os.getppid()):continue
        try:
            data=(proc/'cmdline').read_bytes()+(proc/'environ').read_bytes()
        except (FileNotFoundError,PermissionError,ProcessLookupError):continue  # other users cannot own these 0700 fixtures
        for match in re.finditer(re.escape(str(root).encode())+rb'/[0-9a-f]{12}',data):live_paths.add(match.group().decode())
    os.chdir(repo/'.dev/control-bench/sites');frappe.init(site='control.localhost');frappe.connect()
    frappe.db.sql('SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED');frappe.db.rollback()
    counts={}
    try:
        for directory in ([Path(args.directory)] if args.directory else sorted(root.iterdir())):
            try:
                with (repo/'.dev/node-fixture-cleanup.lock').open('a') as guard:
                    fcntl.flock(guard,fcntl.LOCK_EX)
                    for attempt in range(3):
                        try:
                            if not directory.exists():result='already_removed'
                            else:result=cleanup(directory,root,live_paths,parent=bool(args.directory))
                            frappe.db.rollback();break
                        except frappe.QueryDeadlockError:
                            frappe.db.rollback()
                            if attempt==2:raise
            except Exception as error:
                print(json.dumps(dict(directory=directory.name,error=type(error).__name__)),flush=True)
                frappe.db.rollback();result='retained_error'
            counts[result]=counts.get(result,0)+1
        print(json.dumps(counts))
        if counts.get('retained_error'):raise RuntimeError('Node fixture cleanup retained errors')
    finally:frappe.destroy()

if __name__=='__main__':run()
