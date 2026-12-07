import io
import json
import os
import time
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path

import frappe
import pytest

from flock_control import api
from flock_control.authority import enforcement, lobby, sessions as sessions_mod
from flock_control.authority.grants import consume, issue
from flock_control.authority.operations import ControlError, _record_delivery, digest, insert, is_retryable_db_error
from flock_control.metering import ledger
from flock_control.processing import recording, runs


@pytest.fixture
def database():
    frappe.init(site='control.localhost', sites_path=os.getcwd())
    frappe.connect()
    yield
    if getattr(frappe.local, 'db', None):
        frappe.db.rollback()
    frappe.destroy()


def _project():
    project = 'test-rel-' + uuid.uuid4().hex[:12]
    insert('Project', project, status='active', resource_version=0)
    return project


def _wsgi_invoke(path_info: str, body: bytes = b'{}'):
    fleet = open(os.path.join(os.environ['FLOCK_DATA_DIR'], 'fleet-secret')).read().strip()
    captured = {}

    def start_response(status, headers):
        captured['status'] = status

    environ = {
        'PATH_INFO': path_info,
        'REQUEST_METHOD': 'POST',
        'HTTP_AUTHORIZATION': 'Bearer ' + fleet,
        'HTTP_X_FLOCK_PROTOCOL': '1',
        'CONTENT_LENGTH': str(len(body)),
        'wsgi.input': io.BytesIO(body),
    }
    return api.application(environ, start_response), captured


def _recording_values(run, *fields):
    Record = frappe.qb.Table('jb_recording')
    return tuple(
        frappe.qb.from_(Record)
        .select(*(getattr(Record, field) for field in fields))
        .where(Record.run == run)
        .run()[0]
    )


def test_outbox_stores_session_id_and_unassigned_revoked_intents_do_not_starve_delivery(database):
    project = _project()
    g1 = issue(project, dict(room='outbox-room', subject='assigned-user'))
    c1 = consume(dict(token=g1['token'], project=project, room='outbox-room', protocol=1))
    enforcement.lease(dict(project=project, session=c1['session'], generation='gen-1', node_id='n', worker_id='w'))
    enforcement.activate(dict(project=project, connection=c1['connection'], generation='gen-1'))
    g2 = issue(project, dict(room='outbox-room', subject='unassigned-user'))
    consume(dict(token=g2['token'], project=project, room='outbox-room', protocol=1))

    op_id = 'end-' + uuid.uuid4().hex[:8]
    enforcement.moderate(project, dict(kind='end_room', room='outbox-room', operation_id=op_id))
    outbox_name = digest([project, op_id])
    assert frappe.db.get_value('Outbox', outbox_name, 'session_id') == c1['session']

    res = enforcement.receipt(dict(id=outbox_name, project=project, generation='gen-1'))
    assert res['delivered'] is True
    assert frappe.db.get_value('Outbox', outbox_name, 'delivered_at') is not None


def test_lobby_save_prunes_left_prior_session_entries_and_keeps_ending_session_intact(database):
    project = _project()
    grant = issue(project, dict(room='prune-room', subject='host-u', role='host', meeting_type='restricted'))
    claims = consume(dict(token=grant['token'], project=project, room='prune-room', protocol=1))
    state = lobby.load(project, 'prune-room')
    for i in range(40):
        state['entries'][f'left-{i}'] = dict(
            id=f'left-{i}', revision='r', presence='p', connection='c',
            session=claims['session'], subject=f's-{i}', endpoint='e', name='n',
            role='guest', status='left', expires=time.time() - 10,
        )
        state['entries'][f'old-session-{i}'] = dict(
            id=f'old-session-{i}', revision='r', presence='p', connection='c',
            session='stale-prior-session', subject=f'o-{i}', endpoint='e', name='n',
            role='guest', status='admitted', expires=time.time() + 60,
        )
    state['entries']['live-waiter'] = dict(
        id='live-waiter', revision='r', presence='p', connection='c',
        session=claims['session'], subject='live', endpoint='e', name='n',
        role='guest', status='waiting', expires=time.time() + 120,
    )
    state['entries']['live-left'] = dict(
        id='live-left', revision='r', presence='p', connection='c',
        session=claims['session'], subject='banned', endpoint='e', name='n',
        role='guest', status='left', expires=time.time() + 120,
    )
    lobby.save(project, 'prune-room', state)
    assert list(lobby.load(project, 'prune-room')['entries'].keys()) == ['live-waiter', 'live-left']

    ending = sessions_mod.ensure(project, dict(room='ending-lobby-room', operation_id='op-end-1'))
    frappe.db.set_value('Session', ending['session'], 'status', 'ending')
    ending_state = lobby.load(project, 'ending-lobby-room')
    ending_state['entries']['wait-1'] = dict(
        id='wait-1', revision='r', presence='p', connection='c',
        session=ending['session'], subject='alice', endpoint='e', name='Alice',
        role='guest', status='waiting', expires=time.time() + 120,
    )
    ending_state['entries']['left-1'] = dict(
        id='left-1', revision='r', presence='p', connection='c',
        session=ending['session'], subject='bob', endpoint='e', name='Bob',
        role='guest', status='left', expires=time.time() - 10,
    )
    lobby.save(project, 'ending-lobby-room', ending_state)
    assert frappe.db.get_value('Session', ending['session'], 'status') == 'ending'
    assert list(lobby.load(project, 'ending-lobby-room')['entries'].keys()) == ['wait-1']


def test_wsgi_retries_transient_innodb_deadlock(monkeypatch):
    attempts = {'n': 0}
    orig_connect = frappe.connect

    def patched_connect(*args, **kwargs):
        orig_connect(*args, **kwargs)
        orig_sql = frappe.db.sql

        def flaky_sql(query, *a, **kw):
            if query == 'select 1' and attempts['n'] < 2:
                attempts['n'] += 1
                raise frappe.QueryDeadlockError('Deadlock found when trying to get lock')
            return orig_sql(query, *a, **kw)

        frappe.db.sql = flaky_sql

    monkeypatch.setattr(frappe, 'connect', patched_connect)
    response, captured = _wsgi_invoke('/internal/v1/health')
    assert captured['status'] == '200 OK'
    assert json.loads(response[0])['status'] == 'ok'
    assert attempts['n'] == 2


def test_wsgi_retries_mutating_deadlock_after_operation_insert(monkeypatch):
    import hashlib
    frappe.init(site='control.localhost', sites_path=os.getcwd())
    frappe.connect()
    project = _project()
    secret = 'sec-' + uuid.uuid4().hex
    secret_hash = hashlib.sha256(secret.encode()).hexdigest()
    insert('Backend Credential', secret_hash, project=project,
           secret_hash=secret_hash, status='active')
    grant = issue(project, dict(room='mut-room', subject='target-user'))
    consume(dict(token=grant['token'], project=project, room='mut-room', protocol=1))
    frappe.db.commit()
    frappe.destroy()

    attempts = {'n': 0}
    orig_connect = frappe.connect

    def patched_connect(*args, **kwargs):
        orig_connect(*args, **kwargs)
        orig_sql = frappe.db.sql

        def deadlocked_sql(query, *a, **kw):
            if isinstance(query, str) and query.startswith('INSERT INTO `tabOutbox`') and attempts['n'] == 0:
                attempts['n'] = 1
                raise frappe.QueryDeadlockError('simulated deadlock')
            return orig_sql(query, *a, **kw)

        frappe.db.sql = deadlocked_sql

    monkeypatch.setattr(frappe, 'connect', patched_connect)
    op_id = 'mut-op-' + uuid.uuid4().hex[:8]
    body = json.dumps(dict(
        backend_authorization='Bearer ' + secret,
        request=dict(kind='end_room', room='mut-room', operation_id=op_id),
    )).encode()
    response, captured = _wsgi_invoke('/internal/v1/moderate', body)
    assert captured['status'] == '200 OK'
    assert json.loads(response[0])['accepted'] is True
    assert attempts['n'] == 1

    frappe.init(site='control.localhost', sites_path=os.getcwd())
    frappe.connect()
    try:
        assert frappe.db.count('Operation', dict(project=project, operation_id=op_id)) == 1
        assert frappe.db.count('Outbox', dict(project=project)) == 1
    finally:
        frappe.db.rollback()
        frappe.destroy()


def test_wsgi_refuses_deadlock_retry_outside_pure_database_paths(monkeypatch):
    from flock_control.metering import quarantine
    monkeypatch.setattr(quarantine, 'authenticate', lambda authorization: 'test-operator')
    attempts = {'n': 0}
    orig_connect = frappe.connect
    markers = ('select resource_version from `tabproject`', 'delete from `jb_recording_worker`')

    def patched_connect(*args, **kwargs):
        orig_connect(*args, **kwargs)
        orig_sql = frappe.db.sql

        def deadlocked_sql(query, *a, **kw):
            if isinstance(query, str) and any(marker in query.lower() for marker in markers):
                attempts['n'] += 1
                raise frappe.QueryDeadlockError('simulated deadlock')
            return orig_sql(query, *a, **kw)

        frappe.db.sql = deadlocked_sql

    monkeypatch.setattr(frappe, 'connect', patched_connect)
    checkpoint = json.dumps(dict(project='retry-op', source_id='s', boot_id='b',
                                execution_generation='g', leg_type='direct', sequence='1'))
    operator_body = json.dumps(dict(checkpoint=checkpoint, reason='probe')).encode()
    response, captured = _wsgi_invoke('/operator/v1/usage-quarantine', operator_body)
    assert captured['status'] == '500 Internal Server Error'
    assert json.loads(response[0])['code'] == 'control_unavailable'
    assert attempts['n'] == 1
    response, captured = _wsgi_invoke('/internal/v1/recording-maintain')
    assert captured['status'] == '500 Internal Server Error'
    assert json.loads(response[0])['code'] == 'control_unavailable'
    assert attempts['n'] == 2


def test_ledger_evidence_keyset_paginates_without_filesort(database, monkeypatch):
    project = _project()
    grant = issue(project, dict(room='ev-room', subject='alice'))
    claims = consume(dict(token=grant['token'], project=project, room='ev-room', protocol=1))
    session = claims['session']
    now_str = datetime.now(timezone.utc).replace(tzinfo=None).strftime('%Y-%m-%d %H:%M:%S')
    rows = []
    for i in range(1, 2501):
        gen = f'gen-{i % 5}'
        rows.append((
            f'{project}-row-{i:06d}', now_str, now_str, 'Administrator', 'Administrator',
            project, session, claims['connection'], gen, str(i), 'direct', '10', str(i * 10),
            'measured', now_str, now_str,
        ))
    frappe.db.bulk_insert(
        'Usage Ledger Entry',
        fields=('name', 'creation', 'modified', 'owner', 'modified_by',
                'project', 'session', 'connection', 'usage_generation', 'sequence', 'leg_type',
                'quantity', 'cumulative', 'disposition', 'window_start', 'window_end'),
        values=rows,
    )
    captured = {}
    real_sql = frappe.db.sql

    def capture(query, *args, **kwargs):
        if isinstance(query, str) and 'FROM `tabUsage Ledger Entry`' in query and 'LIMIT 2000' in query:
            captured['sql'] = query
            captured['params'] = args[0] if args else ()
        return real_sql(query, *args, **kwargs)

    monkeypatch.setattr(frappe.db, 'sql', capture)
    ledger.evidence(dict(project=project, session=session))
    assert captured, 'ledger.evidence did not issue its keyset query'
    explain = real_sql('EXPLAIN ' + captured['sql'], captured['params'], as_dict=True)
    assert explain and 'Using filesort' not in (explain[0].get('Extra') or '')
    before_sort = int(real_sql("SHOW SESSION STATUS LIKE 'Sort_rows'")[0][1])
    view = ledger.evidence(dict(project=project, session=session))
    after_sort = int(real_sql("SHOW SESSION STATUS LIKE 'Sort_rows'")[0][1])
    assert after_sort == before_sort
    assert view['direct'] == str(2500 * 10)
    assert len(view['watermarks']) == 5


def test_reconcile_fair_share_prevents_noisy_room_starvation_and_caps_batch_at_200(database):
    project = _project()
    expired_at = (datetime.now(timezone.utc) - timedelta(seconds=30)).replace(tzinfo=None)
    sessions = []
    for room, count in (('noisy-room', 230), ('quiet-room', 10)):
        session = None
        for i in range(count):
            grant = issue(project, dict(room=room, subject=f'u-{room}-{i}'))
            claims = consume(dict(token=grant['token'], project=project, room=room, protocol=1))
            session = claims['session']
            frappe.db.set_value('Connection Intent', claims['connection'], 'expires_at', expired_at)
        sessions.append(dict(project=project, session=session))
    enforcement.reconcile(dict(sessions=sessions))
    assert frappe.db.count('Connection Intent', dict(project=project, session=sessions[1]['session'], status='intended')) == 0
    assert frappe.db.count('Connection Intent', dict(project=project, session=sessions[0]['session'], status='intended')) == 40
    enforcement.reconcile(dict(sessions=sessions))
    assert frappe.db.count('Connection Intent', dict(project=project, status='intended')) == 0


def test_outbox_delivery_rejects_empty_session_id_on_enforcement_topic(database):
    project = _project()
    with pytest.raises(ValueError, match='enforcement outbox requires session_id'):
        _record_delivery(
            project, 'op-missing-session', 'remove_participant',
            dict(kind='remove_participant', subject='u'),
        )


def test_ledger_revision_uses_exact_decimal_sum_for_negative_and_64bit_quantities(database):
    project = _project()
    grant = issue(project, dict(room='signed-room', subject='alice'))
    claims = consume(dict(token=grant['token'], project=project, room='signed-room', protocol=1))
    session = claims['session']
    now_dt = datetime.now(timezone.utc).replace(tzinfo=None)
    now_str = now_dt.strftime('%Y-%m-%d %H:%M:%S')
    period = now_dt.strftime('%Y-%m')
    big = 2**63 + 100
    rows = [
        (f'{project}-s1', now_str, now_str, 'Administrator', 'Administrator',
         project, session, claims['connection'], 'gen-1', '1', 'direct', str(big), str(big),
         'inner_transport_octets', period, 'measured', now_str, now_str),
        (f'{project}-s2', now_str, now_str, 'Administrator', 'Administrator',
         project, session, claims['connection'], 'gen-1', '2', 'direct', '-30', str(big - 30),
         'inner_transport_octets', period, 'measured', now_str, now_str),
    ]
    frappe.db.bulk_insert(
        'Usage Ledger Entry',
        fields=('name', 'creation', 'modified', 'owner', 'modified_by',
                'project', 'session', 'connection', 'usage_generation', 'sequence', 'leg_type',
                'quantity', 'cumulative', 'unit', 'period', 'disposition', 'window_start', 'window_end'),
        values=rows,
    )
    res = ledger.revision(dict(project=project, period=period, operation_id='rev-signed-' + uuid.uuid4().hex[:8]))
    assert res['quantity'] == str(big - 30)


def test_ledger_revision_rejects_non_numeric_quantity_loudly(database):
    for idx, bad_value in enumerate(('corrupted', '123\n', ' 45', '')):
        project = _project()
        grant = issue(project, dict(room='corrupt-room', subject='alice'))
        claims = consume(dict(token=grant['token'], project=project, room='corrupt-room', protocol=1))
        session = claims['session']
        now_dt = datetime.now(timezone.utc).replace(tzinfo=None)
        now_str = now_dt.strftime('%Y-%m-%d %H:%M:%S')
        period = now_dt.strftime('%Y-%m')
        frappe.db.bulk_insert(
            'Usage Ledger Entry',
            fields=('name', 'creation', 'modified', 'owner', 'modified_by',
                    'project', 'session', 'connection', 'usage_generation', 'sequence', 'leg_type',
                    'quantity', 'cumulative', 'unit', 'period', 'disposition', 'window_start', 'window_end'),
            values=[(
                f'{project}-bad{idx}', now_str, now_str, 'Administrator', 'Administrator',
                project, session, claims['connection'], f'gen-bad-{project}-{idx}', '1', 'direct', bad_value, '100',
                'inner_transport_octets', period, 'measured', now_str, now_str,
            )],
        )
        with pytest.raises(ControlError) as exc:
            ledger.revision(dict(project=project, period=period, operation_id='rev-bad-' + uuid.uuid4().hex[:8]))
        assert exc.value.code == 'ledger_corrupt', f'Failed to reject bad quantity {bad_value!r}'


def test_recording_maintain_gc_progresses_past_limit_50_without_starvation(database, tmp_path, monkeypatch):
    monkeypatch.setenv('FLOCK_DATA_DIR', str(tmp_path))
    monkeypatch.setenv('FLOCK_RECORDING_REALM', uuid.uuid4().hex)
    rec_root = tmp_path / 'recordings'
    now = runs.milliseconds()
    created = []
    for idx in range(60):
        capture_id = f'{idx:032x}'
        run_id = f'{idx + 1000:032x}'
        win_attempt = f'{idx + 2000:032x}'
        stale_attempt = f'{idx + 3000:032x}'
        run_dir = rec_root / capture_id
        run_dir.mkdir(parents=True)
        stale_tmp = run_dir / f'{stale_attempt}.mp4.tmp'
        stale_tmp.write_bytes(b'partial')
        keep_final = run_dir / f'{win_attempt}.mp4'
        keep_final.write_bytes(b'complete')
        unrelated = run_dir / 'notes.mp4'
        unrelated.write_bytes(b'keep-non-attempt')
        frappe.db.sql(
            """insert into jb_recording (capture, run, allowance, outcome, artifact, cleaned, attempt_gc, realm)
            values (%s, %s, 1000, 'complete', %s, 0, 0, %s)""",
            (capture_id, run_id, json.dumps(dict(attempt=win_attempt, bytes=8)), recording._realm()),
        )
        created.append((stale_tmp, keep_final, unrelated))
    recording._maintain(now)
    cleaned_after_1 = sum(1 for stale, _, _ in created if not stale.exists())
    assert cleaned_after_1 == 50
    recording._maintain(now)
    assert all(not stale.exists() for stale, _, _ in created)
    assert all(keep.exists() and unrelated.exists() for _, keep, unrelated in created)


def test_recording_maintain_isolates_corrupt_artifact_row_with_bounded_retry_and_quarantine(database, tmp_path, monkeypatch):
    monkeypatch.setenv('FLOCK_DATA_DIR', str(tmp_path))
    monkeypatch.setenv('FLOCK_RECORDING_REALM', uuid.uuid4().hex)
    rec_root = tmp_path / 'recordings'
    now = runs.milliseconds()
    bad_cap, bad_run = '0' * 32, '0' * 32
    ok_cap, ok_run = '1' * 32, '1' * 32
    win_att, stale_att = 'a' * 32, 'b' * 32
    ok_dir = rec_root / ok_cap
    ok_dir.mkdir(parents=True)
    stale_file = ok_dir / f'{stale_att}.mp4.tmp'
    stale_file.write_bytes(b'stale')
    keep_file = ok_dir / f'{win_att}.mp4'
    keep_file.write_bytes(b'good')
    frappe.db.sql(
        """insert into jb_recording (capture, run, allowance, outcome, artifact, cleaned, attempt_gc, realm)
        values (%s, %s, 1000, 'complete', 'not-valid-json', 0, 0, %s)""",
        (bad_cap, bad_run, recording._realm()),
    )
    frappe.db.sql(
        """insert into jb_recording (capture, run, allowance, outcome, artifact, cleaned, attempt_gc, realm)
        values (%s, %s, 1000, 'complete', %s, 0, 0, %s)""",
        (ok_cap, ok_run, json.dumps(dict(attempt=win_att, bytes=4)), recording._realm()),
    )
    metrics = recording._maintain(now)
    assert not stale_file.exists()
    assert keep_file.exists()
    assert _recording_values(bad_run, 'attempt_gc', 'gc_failures') == (0, 1)
    assert _recording_values(bad_run, 'gc_next_at')[0] == now + 30_000
    assert _recording_values(ok_run, 'attempt_gc', 'gc_failures') == (1, 0)
    assert metrics['gc_error_rows'] >= 1
    assert metrics['quarantined'] == 0

    metrics = recording._maintain(now)
    assert _recording_values(bad_run, 'attempt_gc', 'gc_failures') == (0, 1)
    next_at = _recording_values(bad_run, 'gc_next_at')[0]
    assert next_at > now
    metrics = recording._maintain(next_at)
    assert _recording_values(bad_run, 'attempt_gc', 'gc_failures') == (0, 2)
    assert _recording_values(bad_run, 'gc_next_at')[0] == next_at + 60_000

    while True:
        _, failures, next_at = _recording_values(bad_run, 'attempt_gc', 'gc_failures', 'gc_next_at')
        if failures >= recording.MAX_GC_FAILURES:
            break
        metrics = recording._maintain(next_at)
    assert _recording_values(bad_run, 'attempt_gc', 'cleaned', 'gc_failures') == (
        0, 0, recording.MAX_GC_FAILURES)
    assert metrics['quarantined'] == 1
    assert metrics['gc_error_rows'] >= 1
    metrics = recording._maintain(next_at + 3_600_000)
    assert _recording_values(bad_run, 'attempt_gc', 'cleaned', 'gc_failures') == (
        0, 0, recording.MAX_GC_FAILURES)
    assert metrics['quarantined'] == 1

    del_cap, del_run = '2' * 32, '2' * 32
    del_dir = rec_root / del_cap
    del_dir.mkdir(parents=True)
    (del_dir / 'file.mp4').write_bytes(b'data')
    frappe.db.sql(
        """insert into jb_processing_run (id, kind, project, session, pool, gateway, configuration, output_refs, state, owner_until, retry_at)
        values (%s, 'recording', 'p', 's', 'recording', 'g', '{}', '{}', 'complete', 0, 0)""",
        (del_run,),
    )
    frappe.db.sql(
        """insert into jb_recording (capture, run, allowance, retained, outcome, artifact, acknowledged, cleaned, deleted, realm)
        values (%s, %s, 1000, 4, 'complete', null, 1, 0, 1, %s)""",
        (del_cap, del_run, recording._realm()),
    )
    real_unlink = Path.unlink
    fail_once = {'boom': True}
    def flaky_unlink(self, *args, **kwargs):
        if fail_once['boom'] and self.parent == del_dir:
            fail_once['boom'] = False
            raise OSError('transient EIO')
        return real_unlink(self, *args, **kwargs)
    monkeypatch.setattr(Path, 'unlink', flaky_unlink)
    recording._maintain(now)
    assert _recording_values(del_run, 'cleaned', 'retained', 'gc_failures') == (0, 4, 1)
    assert _recording_values(del_run, 'gc_next_at')[0] > now
    assert del_dir.exists()
    recording._maintain(now)
    assert _recording_values(del_run, 'cleaned', 'retained', 'gc_failures') == (0, 4, 1)
    frappe.db.sql('update jb_recording set gc_failures=%s, gc_next_at=0 where run=%s',
                  (recording.MAX_GC_FAILURES, del_run))
    recording._maintain(now)
    assert _recording_values(del_run, 'cleaned', 'retained', 'gc_failures') == (1, 0, 0)
    assert not del_dir.exists()


def test_recording_maintain_reraises_frappe_deadlock_and_timeout_without_quarantine(database, tmp_path, monkeypatch):
    import pymysql
    monkeypatch.setenv('FLOCK_DATA_DIR', str(tmp_path))
    monkeypatch.setenv('FLOCK_RECORDING_REALM', uuid.uuid4().hex)
    rec_root = tmp_path / 'recordings'
    now = runs.milliseconds()
    cap, run_id, win_att = 'c' * 32, 'd' * 32, 'e' * 32
    rec_dir = rec_root / cap
    rec_dir.mkdir(parents=True)
    (rec_dir / f'{win_att}.mp4').write_bytes(b'good')
    frappe.db.sql(
        """insert into jb_recording (capture, run, allowance, outcome, artifact, cleaned, attempt_gc, realm)
        values (%s, %s, 1000, 'complete', %s, 0, 0, %s)""",
        (cap, run_id, json.dumps(dict(attempt=win_att, bytes=4)), recording._realm()),
    )
    for exc_cls, errno in ((frappe.QueryDeadlockError, 1213), (frappe.QueryTimeoutError, 1205)):
        real_sql = frappe.db.sql
        wrapped = exc_cls(pymysql.err.OperationalError(errno, 'simulated contention'))
        assert is_retryable_db_error(wrapped) is True

        def fail_update(query, values=None, *args, **kwargs):
            if isinstance(query, str) and query.lstrip().upper().startswith('UPDATE') and 'attempt_gc' in query:
                raise wrapped
            return real_sql(query, values, *args, **kwargs)

        monkeypatch.setattr(frappe.db, 'sql', fail_update)
        with pytest.raises(exc_cls):
            recording._maintain(now)
        monkeypatch.setattr(frappe.db, 'sql', real_sql)
        assert _recording_values(run_id, 'attempt_gc', 'gc_failures') == (0, 0)


def test_reconcile_query_uses_connection_intent_index(database):
    project = _project()
    frappe.db.add_index('Connection Intent', ['project', 'session', 'status', 'expires_at'])
    index_rows = frappe.db.sql(
        "SHOW INDEX FROM `tabConnection Intent` WHERE Key_name=%s",
        ('project_session_status_expires_at_index',),
        as_dict=True,
    )
    assert index_rows, 'Expected project_session_status_expires_at_index on tabConnection Intent'
    ordered = sorted(index_rows, key=lambda row: row.Seq_in_index)
    assert [row.Column_name for row in ordered] == ['project', 'session', 'status', 'expires_at']
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    sql, params = enforcement._scoped_reconcile_sql(now, [(project, f'sess-{project}')], enforcement.RECONCILE_BATCH_LIMIT)
    plan = frappe.db.sql('EXPLAIN ' + sql, params, as_dict=True)
    intent_rows = [row for row in plan if row.get('table') == 'tabConnection Intent']
    assert intent_rows, f'Expected tabConnection Intent in EXPLAIN plan: {plan!r}'
    assert all('project_session_status_expires_at_index' in (row.get('possible_keys') or '') for row in intent_rows), (
        f'Expected composite index in possible_keys, got: {intent_rows!r}'
    )


def test_real_mariadb_innodb_deadlock_classified_as_retryable():
    import concurrent.futures
    import threading

    frappe.init(site='control.localhost', sites_path=os.getcwd())
    frappe.connect()
    p1 = 'test-dl-a-' + uuid.uuid4().hex[:8]
    p2 = 'test-dl-b-' + uuid.uuid4().hex[:8]
    try:
        insert('Project', p1, status='active', resource_version=0)
        insert('Project', p2, status='active', resource_version=0)
        frappe.db.commit()
    finally:
        frappe.destroy()

    barrier = threading.Barrier(2, timeout=5)
    caught = []

    def lock_pair(first, second):
        frappe.init(site='control.localhost', sites_path=os.getcwd())
        frappe.connect()
        try:
            frappe.db.sql('SELECT name FROM `tabProject` WHERE name=%s FOR UPDATE', (first,))
            barrier.wait()
            frappe.db.sql('SELECT name FROM `tabProject` WHERE name=%s FOR UPDATE', (second,))
            frappe.db.commit()
        except Exception as exc:
            frappe.db.rollback()
            caught.append(exc)
        finally:
            frappe.destroy()

    try:
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            f1 = pool.submit(lock_pair, p1, p2)
            f2 = pool.submit(lock_pair, p2, p1)
            f1.result()
            f2.result()
        assert len(caught) == 1, f'Expected exactly 1 real InnoDB deadlock, got {caught!r}'
        assert is_retryable_db_error(caught[0]) is True, f'Real MariaDB deadlock not retryable: {type(caught[0])} {caught[0].args!r}'
    finally:
        frappe.init(site='control.localhost', sites_path=os.getcwd())
        frappe.connect()
        try:
            frappe.db.delete('Project', {'name': ['in', [p1, p2]]})
            frappe.db.commit()
        finally:
            frappe.destroy()
