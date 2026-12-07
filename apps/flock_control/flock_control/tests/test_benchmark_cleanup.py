import os
import uuid
import frappe
import pytest
from flock_control.authority.operations import insert


def test_cleanup_refuses_unproven_project_and_pending_usage(tmp_path):
    from flock_control.benchmark_cleanup import cleanup
    import sqlite3
    import json
    frappe.init(site='control.localhost',sites_path=os.getcwd());frappe.connect()
    try:
        p='throughput-'+uuid.uuid4().hex
        insert('Project',p,status='active',resource_version=0)
        assert cleanup([p],tmp_path)['removed']==[]
        assert frappe.db.exists('Project',p)
        from flock_control.authority.grants import issue,consume
        from flock_control.authority.enforcement import lease,activate
        c=consume(dict(token=issue(p,dict(room='bench-0',subject='p-0'))['token'],project=p,room='bench-0',protocol=1))
        lease(dict(project=p,session=c['session'],generation='bench-owner-0',node_id='throughput-bench',worker_id='w-0'))
        activate(dict(project=p,connection=c['connection'],generation='bench-owner-0'))
        db=sqlite3.connect(tmp_path/'spool.sqlite');db.execute('create table records(body text,ack int)');db.execute('insert into records values (?,0)',(json.dumps(dict(project=p)),));db.commit()
        assert cleanup([p],tmp_path)['removed']==[]
        assert frappe.db.exists('Project',p)
        db.execute('update records set ack=1');db.execute('create table observations(body text,emitted int)');db.execute('insert into observations values (?,5)',(json.dumps(dict(project=p)),));db.commit()
        assert cleanup([p],tmp_path)['removed']==[]
        db.execute("update observations set body='null'");db.commit();db.close()
        assert cleanup([p],tmp_path)['removed']==[p]
        assert not frappe.db.exists('Project',p)
        with pytest.raises(ValueError):cleanup(['alpha'],tmp_path)
    finally:frappe.db.rollback();frappe.destroy()
