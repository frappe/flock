"""The list of machines that Beacon reads."""
import uuid

import frappe
import pytest

from flock_control import beacon
from flock_control.authority import node_access, nodes, tern_nodes
from flock_control.authority.operations import ControlError


def listed(token):
    return beacon.resources(dict(beacon_authorization=f'token {token}'))['resources']


def test_each_machine_is_listed_as_its_telemetry_names_it(session):
    names = {status: f'{status.lower()}-{uuid.uuid4().hex[:8]}' for status in ('Pending', *nodes.STATUSES)}
    for status, name in names.items():
        node_access.issue_secret(name)
        if status != 'Pending':
            nodes.set_status(name, status)
    node_access.issue_secret('Control')
    odd = f'odd-{uuid.uuid4().hex[:8]}'
    node_access.issue_secret(odd)
    frappe.db.set_value('Media Node', odd, 'status', 'From a newer release')
    same, gone = names['Active'], f'gone-{uuid.uuid4().hex[:8]}'
    tern_nodes.issue_secret(same)
    tern_nodes.issue_secret(gone)
    tern_nodes.retire(gone)
    rows = listed(beacon.issue_token()['token'])
    assert rows[0] == dict(resource_id='flock:control', resource_type='Flock Control', parent_id='',
                           title='Flock Control', status='Active')
    terns = {row['resource_id']: row for row in rows if row['resource_type'] == 'Flock Tern Node'}
    assert (terns[f'flock:tern:{same}']['status'], terns[f'flock:tern:{gone}']['status']) == ('Active', 'Terminated')
    found = {row['title']: row for row in rows if row['resource_type'] != 'Flock Tern Node'}
    assert {status: found[name]['status'] for status, name in names.items()} == {
        'Pending': 'Pending', 'Active': 'Active', 'Draining': 'Active', 'Retired': 'Terminated'}
    assert found[odd]['status'] == 'Pending'
    assert found[names['Active']]['resource_id'] == f'flock:{names["Active"]}'
    assert found[names['Active']]['resource_type'] == 'Flock Media Node'
    identities = [row['resource_id'].lower() for row in rows]
    assert len(set(identities)) == len(identities)


def test_only_the_newest_token_is_accepted(session):
    frappe.db.delete('DefaultValue', dict(defkey=beacon.TOKEN_HASH))
    for authorization in (None, 7, '', 'token ', 'token None'):
        with pytest.raises(ControlError, match='invalid_beacon_credentials'):
            beacon.resources(dict(beacon_authorization=authorization))
    frappe.cache.set_value('beacon-test-kept', 'yes')
    old, new = (beacon.issue_token()['token'] for _ in range(2))
    assert frappe.cache.get_value('beacon-test-kept') == 'yes'
    frappe.cache.delete_value('beacon-test-kept')
    assert listed(new)
    for authorization in (f'token {old}', f'Bearer {new}', new, f'token {new} '):
        with pytest.raises(ControlError, match='invalid_beacon_credentials'):
            beacon.resources(dict(beacon_authorization=authorization))
    stored = frappe.get_all('DefaultValue', filters=dict(defkey=beacon.TOKEN_HASH), pluck='defvalue')
    assert len(stored) == 1 and new not in stored[0]
