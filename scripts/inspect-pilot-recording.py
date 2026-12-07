#!/usr/bin/env python3
"""Read paired pilot delivery metadata without exposing credentials or recipients."""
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
    'meet_room': state['room'], 'capture_started_at': ['>=', after],
}, fields=['capture', 'name', 'artifact', 'status'], order_by='capture_started_at desc', limit=1)
if not jobs:
    print('null')
    sys.exit()
transcript = jobs[0]
capture = transcript.capture
receipt = frappe.db.get_value('Integration Request', {
    'request_id': capture, 'reference_docname': state['room'],
    'integration_request_service': 'Meet SDK recording',
}, 'output')
if not receipt:
    print('null')
    sys.exit()
recording = json.loads(receipt)
video_file = recording.get('file')
transcript_file = transcript.artifact if transcript else None
files = [frappe.db.get_value('File', item, ['name', 'owner', 'folder'], as_dict=True) for item in [video_file, transcript_file] if item]
owner = frappe.db.get_value('Meet Room', state['room'], 'owner')
queued_video = frappe.db.count('Email Queue', {
    'message_id': f'meet-sdk-recording-{capture}@{frappe.local.site}', 'status': 'Not Sent',
})
queued_transcript = frappe.db.count('Email Queue', {
    'reference_doctype': 'Meet Transcription Job', 'reference_name': transcript.name, 'status': 'Not Sent',
}) if transcript else 0
print(json.dumps(dict(
    outcome=recording['outcome'], video=video_file, transcript=transcript_file,
    folder=files[0].folder if files else None, both_in_owner_folder=len(files) == 2 and all(
        file.folder == files[0].folder and file.owner == owner for file in files),
    queued_video=queued_video, queued_transcript=queued_transcript,
)))
