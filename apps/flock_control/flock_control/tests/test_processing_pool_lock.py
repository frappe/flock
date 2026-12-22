import os
import threading
import uuid

import frappe
import pytest

from flock_control.processing import runs

WORKERS = 6
ROUNDS = 25


def _connect():
    frappe.init(site='control.localhost', sites_path=os.getcwd())
    frappe.connect()
    frappe.db.sql('SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED')
    frappe.db.rollback()


@pytest.fixture
def pool():
    name = 'test-lock-' + uuid.uuid4().hex[:12]
    yield name
    _connect()
    frappe.db.sql('delete from jb_processing_pool where name=%s', name)
    frappe.db.commit()
    frappe.destroy()


def test_concurrent_callers_lock_a_pool_without_deadlock(pool):
    barrier = threading.Barrier(WORKERS)
    errors = []

    def work():
        try:
            _connect()
            for _ in range(ROUNDS):
                barrier.wait(timeout=30)
                try:
                    assert runs._pool({'pool': pool}, create=True) == pool
                    frappe.db.commit()
                except Exception as error:
                    errors.append(type(error).__name__)
                    frappe.db.rollback()
        except threading.BrokenBarrierError:
            errors.append('BrokenBarrierError')
        finally:
            frappe.destroy()

    threads = [threading.Thread(target=work) for _ in range(WORKERS)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=60)
    assert errors == []
