import pathlib
import json
import uuid
import frappe
def main():
    base=pathlib.Path(__file__).resolve().parents[3]/'.dev/suite-adapter';state=json.loads((base/'browser-private/input.json').read_text());site='suite-adapter-review.localhost'
    frappe.init(site=site,sites_path='.');frappe.connect();frappe.set_user('Administrator')
    users=['adapter-alice@example.invalid','adapter-bob@example.invalid']
    from frappe.utils.password import update_password
    for user in users:update_password(user,state['password'])
    config=dict(site_uuid=str(uuid.uuid4()),environment='test',users=users,enabled=True,project=state['project'],backend='owned',api_url='http://127.0.0.1:'+str(state['port']),signaling_url='ws://127.0.0.1:'+str(state['port'])+'/signal',credential_file=state['credential'])
    file=pathlib.Path(site)/'site_config.json';data=json.loads(file.read_text());data['meet_internal_sdk']=config;file.write_text(json.dumps(data));frappe.conf.meet_internal_sdk=config
    from suite.meet.internal_sdk import create_room
    room=create_room('Browser isolated review');frappe.set_user(users[0]);doc=frappe.get_doc('Meet Room',room);doc.add_user_to_table('members',users[1],save=True)
    frappe.db.set_single_value('Suite Settings','is_onboarded',1);frappe.db.commit()
    output=base/'browser-private/output.json';output.write_text(json.dumps(dict(users=users,password=state['password'],room=room)));output.chmod(0o600)
    assets=pathlib.Path('assets');assets.mkdir(exist_ok=True)
    (assets/'suite').symlink_to(base/'full-source/suite/public',target_is_directory=True) if not (assets/'suite').exists() else None
    frappe.destroy()


if __name__ == '__main__':
    main()
