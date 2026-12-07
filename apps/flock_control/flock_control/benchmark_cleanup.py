"""Dev-only throughput fixture cleanup. Caller holds the benchmark file lock.

No generic project deletion: require both an exact generated name and authority
provenance, and retain everything if any owned spool has undelivered evidence.
"""
import json
import re
import sqlite3
from pathlib import Path
import frappe
from flock_control.authority.operations import lock


def pending_projects(root):
    pending=set()
    for path in Path(root).rglob('*.sqlite'):
        with sqlite3.connect(path.resolve().as_uri()+'?mode=ro',uri=True) as db:
            tables={r[0] for r in db.execute("select name from sqlite_master where type='table'")}
            if 'records' not in tables:continue
            for table,where in [('records','where ack=0'),('deferred',''),('active',''),('restart_tails',''),('observations','')]:
                if table not in tables:continue
                for (raw,) in db.execute(f'SELECT body FROM {table} {where}'):
                    b=json.loads(raw)
                    if isinstance(b,dict) and b.get('project'):pending.add(b['project'])
    return pending


def cleanup(projects=None,dev_root=None):
    root=dev_root or Path(__file__).resolve().parents[3]/'.dev'
    pending=pending_projects(root)
    projects=projects if projects is not None else frappe.get_all('Project',filters=dict(name=['like','throughput-%']),pluck='name')
    if any(not re.fullmatch(r'throughput-[0-9a-f]{32}',p) for p in projects):raise ValueError('not_a_benchmark_project')
    tables=[r[0] for r in frappe.db.sql("select table_name from information_schema.columns where table_schema=database() and column_name='project'")]
    removed=[];retained=[];affected=set()
    for p in projects:
        if not frappe.db.exists('Project',p):continue
        lock(p)
        assignments=frappe.get_all('Execution Assignment',filters=dict(project=p),fields=['node_id'])
        rooms=frappe.get_all('Room',filters=dict(project=p),pluck='room_id')
        protected=frappe.db.exists('Backend Credential',dict(project=p)) or frappe.db.exists('Site Project',dict(project=p))
        if p in pending or protected or not assignments or any(a.node_id!='throughput-bench' for a in assignments) or not rooms or any(not re.fullmatch(r'bench-[0-9]+',r) for r in rooms):
            retained.append(p);continue
        affected.update(delete_project_rows(p,tables))
        removed.append(p)
    return dict(removed=removed,retained=retained,affected_tables=sorted(affected))



def delete_project_rows(project,tables=None):
    """Internal deletion after fixture provenance, pending checks and Project lock."""
    if tables is None:
        tables=[r[0] for r in frappe.db.sql("select table_name from information_schema.columns where table_schema=database() and column_name='project'")]
    frappe.db.sql('DELETE s FROM `tabUsage Sequence` s JOIN `tabUsage Generation` g ON s.generation=g.name WHERE g.project=%s',project)
    for table in tables:
        quoted='`'+table.replace('`','``')+'`'
        while True:
            frappe.db.sql(f'DELETE FROM {quoted} WHERE project=%s LIMIT 5000',project)
            if frappe.db._cursor.rowcount<5000:break
    frappe.db.sql('DELETE FROM tabProject WHERE name=%s',project)
    return ['tabUsage Sequence',*tables]


def run():
    import argparse
    import os
    parser=argparse.ArgumentParser();parser.add_argument('--optimize',action='store_true');parser.add_argument('--project');args=parser.parse_args()
    root=Path(__file__).resolve().parents[3];os.chdir(root/'.dev/control-bench/sites')
    frappe.init(site='control.localhost');frappe.connect()
    try:
        projects=[args.project] if args.project else frappe.get_all('Project',filters=dict(name=['like','throughput-%']),pluck='name')
        result=dict(removed=[],retained=[],affected_tables=[])
        for project in projects:
            for attempt in range(3):
                try:
                    part=cleanup([project]);frappe.db.commit();break
                except frappe.QueryDeadlockError:
                    frappe.db.rollback()
                    if attempt==2:raise
            for key in result:result[key].extend(part[key])
            print(json.dumps(part),flush=True)
        result['affected_tables']=sorted(set(result['affected_tables']))
        print(json.dumps(result),flush=True)
        if args.optimize:
            for table in result['affected_tables']:
                print('OPTIMIZE',table,flush=True)
                print(frappe.db.sql('OPTIMIZE TABLE `'+table.replace('`','``')+'`'),flush=True)
    finally:frappe.destroy()

if __name__=='__main__':run()
