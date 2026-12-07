#!/usr/bin/env python3
"""Add four owned pilot users without changing the original account file."""
import json
import pathlib
import secrets
import frappe
from frappe.utils.password import update_password
base = pathlib.Path(__file__).resolve().parents[1] / '.dev/suite-pilot'
file = base / 'private/group-accounts.json'
accounts = json.loads(file.read_text()) if file.exists() else {f'flock-group-{i}@example.invalid': secrets.token_urlsafe(24) for i in range(3, 7)}
frappe.init(site='suite-flock-pilot.localhost', sites_path='.')
frappe.connect()
frappe.set_user('Administrator')
for i, (user, password) in enumerate(accounts.items()):
    if not frappe.db.exists('User', user):
        frappe.get_doc(dict(doctype='User', email=user, first_name=f'Group {i+3}', enabled=1, send_welcome_email=0, roles=[dict(role='Suite User')])).insert()
        update_password(user, password)
config_path = pathlib.Path('suite-flock-pilot.localhost/site_config.json')
config = json.loads(config_path.read_text())
config['meet_internal_sdk']['users'] = list(dict.fromkeys(config['meet_internal_sdk']['users'] + list(accounts)))
config_path.write_text(json.dumps(config))
frappe.conf.meet_internal_sdk = config['meet_internal_sdk']
room = frappe.get_doc('Meet Room', json.loads((base/'state.json').read_text())['room'])
for user in accounts:
    room.add_user_to_table('members', user, save=True)
frappe.db.commit()
frappe.destroy()
file.write_text(json.dumps(accounts))
file.chmod(0o600)
print('Four group accounts ready; original accounts unchanged')
