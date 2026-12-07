#!/usr/bin/env python3
"""Configure the private local pilot's signed transcript delivery."""

import json
import os
import secrets
from pathlib import Path

import frappe

def main():
    ROOT = Path(__file__).resolve().parent.parent
    PILOT = ROOT / '.dev/suite-pilot'
    state = json.loads((PILOT / 'state.json').read_text())
    site_config = PILOT / 'bench/sites' / state['site'] / 'site_config.json'
    key_file = PILOT / 'private/transcription-webhook-key'
    if not key_file.exists():
        with open(key_file, 'x', opener=lambda p, f: os.open(p, f, 0o600)) as output:
            output.write(secrets.token_hex(32) + '\n')
    config = json.loads(site_config.read_text())
    config['meet_internal_sdk']['transcription_webhook_key_file'] = str(key_file)
    temporary = site_config.with_suffix('.transcription.tmp')
    with open(temporary, 'w', opener=lambda p, f: os.open(p, f, 0o600)) as output:
        json.dump(config, output, indent=1)
    temporary.chmod(0o600)
    temporary.replace(site_config)
    os.chdir(site_config.parent.parent)
    frappe.init(site=state['site'], sites_path=str(site_config.parent.parent))
    frappe.connect()
    from suite.meet import internal_sdk
    frappe.db.set_default('suspend_email_queue', 1)
    if not frappe.db.exists('Email Account', {'enable_outgoing': 1, 'default_outgoing': 1}):
        frappe.set_user('Administrator')
        frappe.get_doc(dict(doctype='Email Account', email_account_name='Flock pilot queue',
                            email_id='meet-transcription@example.invalid', enable_outgoing=1,
                            default_outgoing=1, smtp_server='example.invalid', smtp_port=25,
                            no_smtp_authentication=1)).insert(ignore_permissions=True)
    room = frappe.get_doc('Meet Room', state['room'])
    result = internal_sdk.Authority(internal_sdk.load(room)).call('/v1/webhooks', {
        'url': 'http://127.0.0.1:18082/api/v2/method/suite.meet.api.internal_sdk.transcription_webhook',
        'secret': key_file.read_text().strip(),
    })
    if not result.get('configured'):
        raise RuntimeError('Pilot webhook configuration failed')
    frappe.db.commit()
    print('Pilot event receiver configured. Email sending is suspended.')


if __name__ == '__main__':
    main()
