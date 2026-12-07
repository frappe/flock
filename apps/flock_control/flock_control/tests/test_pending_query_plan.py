"""Guard the real pending query against retained usage-history scans."""
import os
import frappe
from flock_control.authority import enforcement
from flock_control.authority.operations import digest


def test_scoped_pending_uses_topic_range_without_rowid_filter(monkeypatch):
    frappe.init(site='control.localhost', sites_path=os.getcwd());frappe.connect()
    try:
        sql=frappe.db.sql
        plans=[]
        def observed(query,values=(),*args,**kwargs):
            if 'from `tabOutbox`' in query:
                plans.extend(sql('EXPLAIN '+query,values,as_dict=True))
            return sql(query,values,*args,**kwargs)
        monkeypatch.setattr(frappe.db,'sql',observed)
        project='nt-plan-probe-000000000000-a'
        assert enforcement.pending(dict(sessions=[dict(project=project,room='absent',session=digest([project,'absent',1]))]))==[]
        assert plans
        assert all(p.key=='delivered_at_topic_session_id_index' and 'rowid filter' not in p.Extra.lower() for p in plans)
    finally:
        monkeypatch.undo();frappe.db.rollback();frappe.destroy()


def test_scoped_pending_ignores_stuck_rows_in_other_sessions(monkeypatch):
    import json
    import uuid
    from flock_control.authority.operations import insert
    frappe.init(site='control.localhost', sites_path=os.getcwd());frappe.connect()
    try:
        project = 'nt-plan-stuck-' + uuid.uuid4().hex[:8]
        insert('Project', project, status='active', resource_version=0)
        for i in range(300):
            op = digest([project, f'stuck-{i}'])
            sid = digest([project, f'stuck-room-{i}', 1])
            insert('Operation', op, project=project, operation_id=f'stuck-{i}',
                   request_digest=op, status='accepted', result='{}')
            insert('Outbox', op, project=project, operation=op, topic='end_room',
                   session_id=sid, payload=json.dumps(dict(project=project, room=f'stuck-room-{i}', session=sid, reason='end_room')))
        target_sid = digest([project, 'live-room', 1])
        target_op = digest([project, 'live-op'])
        insert('Operation', target_op, project=project, operation_id='live-op',
               request_digest=target_op, status='accepted', result='{}')
        insert('Outbox', target_op, project=project, operation=target_op, topic='end_room',
               session_id=target_sid, payload=json.dumps(dict(project=project, room='live-room', session=target_sid, reason='end_room')))
        rows = enforcement.pending(dict(sessions=[dict(project=project, room='live-room', session=target_sid)]))
        assert [r['id'] for r in rows] == [target_op]
    finally:
        frappe.db.rollback();frappe.destroy()


def test_scoped_pending_returns_undelivered_row_without_session_id():
    import json
    import uuid
    from flock_control.authority.operations import insert
    frappe.init(site='control.localhost', sites_path=os.getcwd());frappe.connect()
    try:
        project = 'nt-plan-legacy-' + uuid.uuid4().hex[:8]
        insert('Project', project, status='active', resource_version=0)
        room = 'legacy-room'
        session = digest([project, room, 1])
        op = digest([project, 'legacy-op'])
        insert('Operation', op, project=project, operation_id='legacy-op',
               request_digest=op, status='accepted', result='{}')
        insert('Outbox', op, project=project, operation=op, topic='end_room',
               payload=json.dumps(dict(project=project, room=room, reason='end_room')))
        rows = enforcement.pending(dict(sessions=[dict(project=project, room=room, session=session)]))
        assert [r['id'] for r in rows] == [op]
    finally:
        frappe.db.rollback();frappe.destroy()
