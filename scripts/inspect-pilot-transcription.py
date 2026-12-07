#!/usr/bin/env python3
"""Print the newest local pilot delivery after the test's capture start."""
import json
import os
import sys
from datetime import datetime, UTC
from pathlib import Path

import frappe

pilot = Path('.dev/suite-pilot').resolve()
state = json.loads((pilot / 'state.json').read_text())
sites = pilot / 'bench/sites'
os.chdir(sites)
frappe.init(site=state['site'], sites_path=str(sites))
frappe.connect()
after = datetime.fromtimestamp(int(sys.argv[1]) / 1000, UTC).replace(tzinfo=None)
jobs = frappe.get_all('Meet Transcription Job', filters={
    'meet_room': state['room'], 'capture_started_at': ['>=', after]
}, fields=['name', 'capture', 'status', 'artifact', 'notification_sent_at'], order_by='creation desc', limit=1)
if not jobs:
    print('null')
else:
    job = jobs[0]
    job['owner_email_queued'] = bool(frappe.db.exists('Email Queue', {
        'reference_doctype': 'Meet Transcription Job', 'reference_name': job.name, 'status': 'Not Sent'
    }))
    job.pop('notification_sent_at')
    print(json.dumps(job))
