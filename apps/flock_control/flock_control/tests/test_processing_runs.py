from uuid import uuid4

import pytest

from flock_control.authority import sessions
from flock_control.authority.operations import ControlError
from flock_control.processing import runs


def test_lease_renewal_replacement_and_cancellation(session, monkeypatch):
    now = 1000
    monkeypatch.setattr(runs, 'milliseconds', lambda: now)
    assert runs.start(session)['state'] == 'queued'
    assert runs.start(session)['state'] == 'queued'
    first = runs.claim(dict(pool=session['pool']))
    assert first['state'] == 'running'
    assert runs.claim(dict(pool=session['pool'])) is None
    assert runs.verify({**session, **first})['attempt'] == first['attempt']
    now += runs.LEASE_MS - 50
    assert runs.heartbeat(first)['remaining_ms'] == runs.LEASE_MS
    now += 100
    assert runs.touch(session)['attempt'] == first['attempt']
    now += runs.LEASE_MS
    assert runs.touch(session)['state'] == 'retry_wait'
    with pytest.raises(ControlError, match='processing_fenced'):
        runs.verify({**session, **first})
    assert runs.claim(dict(pool=session['pool'])) is None
    now += 2000
    second = runs.claim(dict(pool=session['pool']))
    assert second['run'] == first['run']
    assert second['attempt'] != first['attempt']
    with pytest.raises(ControlError, match='processing_fenced'):
        runs.heartbeat(first)
    assert runs.cancel(session)['state'] == 'cancelled'
    with pytest.raises(ControlError, match='processing_fenced'):
        runs.heartbeat(second)
    assert runs.claim(dict(pool=session['pool'])) is None


def test_admission_capacity_and_immutable_run(session, monkeypatch):
    monkeypatch.setattr(runs, 'CAPACITY', 1)
    runs.start(session)
    with pytest.raises(ControlError, match='processing_conflict'):
        runs.start({**session, 'url':'ws://127.0.0.1:8301/processing'})
    other = sessions.ensure(session['project'], dict(room='second', operation_id='second'))
    other_run = {**session, 'session':other['session'], 'room':'second', 'run':uuid4().hex}
    with pytest.raises(ControlError, match='processing_capacity'):
        runs.start(other_run)
    runs.cancel(session)
    assert runs.start(other_run)['state'] == 'queued'
