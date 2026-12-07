import hashlib,json,os
from pathlib import Path
import frappe,pytest
from flock_control.authority.operations import insert
from flock_control.node_fixture_cleanup import cleanup


def test_node_cleanup_proves_credential_and_preserves_pending_and_live(tmp_path):
    frappe.init(site='control.localhost',sites_path=os.getcwd());frappe.connect()
    try:
        directory=tmp_path/'abcdef123456';directory.mkdir()
        projects=[dict(id='nt-probe-abcdef123456-'+role,secret=role*64) for role in ['a','b']]
        (directory/'credentials.json').write_text(json.dumps(dict(projects=projects)))
        for p in projects:
            insert('Project',p['id'],status='active',resource_version=0)
            key=hashlib.sha256(p['secret'].encode()).hexdigest()
            insert('Backend Credential',key,project=p['id'],secret_hash=key,status='active')
        assert cleanup(directory,tmp_path)=='recent_legacy'
        (directory/'owner.pid').write_text(str(os.getpid()))
        assert cleanup(directory,tmp_path)=='live'
        (directory/'owner.pid').write_text('2147483647')
        import sqlite3
        with sqlite3.connect(directory/'spool.sqlite') as db:
            db.execute('create table records(body text,ack int)')
            db.execute('insert into records values (?,0)',(json.dumps(dict(project=projects[0]['id'])),))
        assert cleanup(directory,tmp_path)=='pending'
        # Only this synthetic spool is discarded; real spools deliver normally.
        (directory/'spool.sqlite').unlink()
        bad=projects.copy();bad[0]={**bad[0], 'secret':'wrong'}
        (directory/'credentials.json').write_text(json.dumps(dict(projects=bad)))
        assert cleanup(directory,tmp_path)=='credential_mismatch'
        (directory/'credentials.json').write_text(json.dumps(dict(projects=projects)))
        assert cleanup(directory,tmp_path)=='removed'
        assert not directory.exists()
        assert all(not frappe.db.exists('Project',p['id']) for p in projects)
        # A bootstrap crash can leave files before either Project exists.
        directory.mkdir();(directory/'credentials.json').write_text(json.dumps(dict(projects=projects)))
        (directory/'owner.pid').write_text('2147483647')
        assert cleanup(directory,tmp_path)=='removed'
        with pytest.raises(ValueError):cleanup(tmp_path/'alpha',tmp_path)
    finally:
        frappe.db.rollback();frappe.destroy()
