#!/usr/bin/env python3
"""Run in the owned pilot bench, as documented. Never reset existing passwords."""
import json
import os
import pathlib
import secrets
import frappe
from frappe.utils.password import update_password
os.umask(0o077)
base = pathlib.Path(__file__).resolve().parents[1] / '.dev/suite-pilot'
file = base / 'private/team-accounts.json'
accounts = json.loads(file.read_text()) if file.exists() else {f'flock-team-{i:02}@example.invalid': secrets.token_urlsafe(24) for i in range(1, 11)}
file.write_text(json.dumps(accounts, indent=2) + '\n')
file.chmod(0o600)
frappe.init(site='suite-flock-pilot.localhost', sites_path='.')
frappe.connect()
frappe.set_user('Administrator')
config_path = pathlib.Path('suite-flock-pilot.localhost/site_config.json')
config = json.loads(config_path.read_text())
config['meet_internal_sdk']['users'] = list(dict.fromkeys(config['meet_internal_sdk']['users'] + list(accounts)))
assert len(config['meet_internal_sdk']['users']) <= 25
config_path.write_text(json.dumps(config))
frappe.conf.meet_internal_sdk = config['meet_internal_sdk']
for i, (user, password) in enumerate(accounts.items(), 1):
    if not frappe.db.exists('User', user):
        frappe.get_doc(dict(doctype='User', email=user, first_name=f'Pilot Team {i:02}', enabled=1, user_type='Website User', send_welcome_email=0, roles=[dict(role='Suite User')])).insert()
        update_password(user, password)
room = frappe.get_doc('Meet Room', json.loads((base/'state.json').read_text())['room'])
for user in accounts:
    room.add_user_to_table('members', user, save=True)
assert not set(accounts).intersection({row.user for row in room.co_hosts})
assert room.owner not in accounts
frappe.db.commit()
frappe.clear_cache()
frappe.destroy()
print('Ten normal team members ready; private credentials saved; original accounts unchanged')
