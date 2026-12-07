"""Pure request/transaction fixtures. These do NOT qualify Frappe DB permissions."""
import ast
import copy
import importlib.util
import json
import os
import tempfile
import pathlib
import sys
import threading
import types
import unittest
from concurrent.futures import ThreadPoolExecutor
from typing import ClassVar

ROOT = pathlib.Path(__file__).resolve().parents[3]
OVERLAY = pathlib.Path(os.environ.get('SUITE_ADAPTER_FIXTURE', ROOT / '.dev/suite-adapter/full-source'))
class Denied(Exception): pass
class Room:
    name='pilot'; title='Pilot'; owner='alice'; meeting_type='restricted'; allow_guest=0; e2ee_enabled=0
    members: ClassVar[list[str]] = ['alice', 'bob']
    banned: ClassVar[list[str]] = []
    active_capture = False
    def get(self,k): return getattr(self,k,None)
    def get_members(self): return self.members
    def is_user_banned(self,u): return u in self.banned
    def is_user_approved(self,u): return u == self.owner or u in self.members
    def has_active_recording(self): return self.active_capture
    def is_host_or_cohost(self,u): return u == self.owner

class AdapterTest(unittest.TestCase):
    def setUp(self):
        self.local=threading.local(); self.local.user='alice'
        self.mutex=threading.RLock(); self.held=threading.local()
        self.room=Room(); self.room.members=['alice','bob'];self.room.banned=[]
        self.c=dict(site_uuid='12345678-1234-4234-8234-123456789abc',environment='test',users=['alice','bob'],project='p',backend='b',enabled=True)
        self.route=dict(version='v1',state='creating',project='p',backend='b',api_url='http://localhost:7999/pilot',signaling_url='ws://localhost:7999/pilot/signal',room='r',site_uuid=self.c['site_uuid'],environment='test',protocol=1,policy='plaintext-restricted-v1',release='flock-dc37960-protocol1',ensure='ensure1',end='end1',session=None,endpoints={},used=[],pending=[])
        self.room.internal_sdk_route=json.dumps(self.route)
        outer=self
        class DB:
            def delete(self, doctype, filters):
                if doctype == 'Meet Room User': outer.room.members=[u for u in outer.room.members if u!=filters['user']]
            def has_column(self, doctype, field): return True
            def get_value(self,doctype,name,field):
                if doctype=='User': return 1
                return getattr(outer.room,field,None)
            def set_value(self,doctype,name,field,value,**kw):setattr(outer.room,field,value)
            def commit(self):
                if getattr(outer.held,'yes',False):outer.held.yes=False;outer.mutex.release()
        class Session:
            @property
            def user(self):return outer.local.user
        def doc(*args,**kwargs):
            self.mutex.acquire();self.held.yes=True
            return copy.deepcopy(self.room)
        def throw(msg,*args):
            raise (args[0] if args else Denied)(msg)
        self.frappe=types.SimpleNamespace(conf={'meet_internal_sdk':self.c},session=Session(),db=DB(),get_doc=doc,PermissionError=Denied,ValidationError=RuntimeError,throw=throw)
        sys.modules['frappe']=self.frappe
        spec=importlib.util.spec_from_file_location('adapter',OVERLAY/'suite/meet/internal_sdk.py')
        self.a=importlib.util.module_from_spec(spec);spec.loader.exec_module(self.a)
        self.original_sleep=self.a.time.sleep
        self.calls=[];self.operations={};self.drop=False;self.token=0;self.closure_delivered=True;self.moderation_delivered=False;self.live=dict(project='p',room='r',session='s1',incarnation=1,status='active')
        self.a.configured=lambda:self.c
        class Remote(self.a.Authority):
            def __init__(self,route):pass
            def call(_,path,payload=None):
                assert not getattr(outer.held,'yes',False),path
                with outer.mutex:
                    outer.calls.append((path,copy.deepcopy(payload)))
                    if path.startswith('/v1/operations/'):return outer.operations.get(path.rsplit('/',1)[1])
                    if path=='/v1/sessions/get':return copy.deepcopy(outer.live)
                    if path=='/v1/sessions/ensure':
                        outer.operations[payload['operation_id']]={'result':copy.deepcopy(outer.live)}
                        if outer.drop: outer.drop=False;raise Denied('lost reply')
                        return copy.deepcopy(outer.live)
                    if path in ('/v1/sessions/end','/v1/moderation'):
                        result=dict(outer.live,accepted=True)
                        outer.operations[payload['operation_id']]={'result':result,'enforcement':{'delivered_at':('proof' if (payload.get('kind')=='close_endpoint' and outer.closure_delivered) or outer.moderation_delivered else None)}}
                        return result
                    if path=='/v1/grants':
                        outer.token+=1
                        return dict(outer.live,protocol=1,token=str(outer.token))
                    raise AssertionError(path)
        self.real_authority=self.a.Authority
        self.a.Authority=Remote
    def tearDown(self):
        self.a.time.sleep=self.original_sleep
        self.frappe.db.commit()
    def request(self,user='alice',activation='a1',version=None):
        self.local.user=user
        try:return self.a.grant('pilot',activation,version)
        finally:self.frappe.db.commit()
    def test_two_normal_users_receive_scoped_distinct_fresh_grants(self):
        first=self.request();second=self.request('bob','b1');fresh=self.request('alice','a1','v1')
        self.assertEqual(first['route'],second['route']);self.assertNotEqual(first['grant']['token'],fresh['grant']['token'])
        grants=[b for p,b in self.calls if p=='/v1/grants']
        member_actions=['publish_audio','publish_video','publish_screen','subscribe','read_data','send_data','use_captions']
        self.assertEqual(grants[0]['actions'], [*member_actions, 'moderate_hands', 'manage_data'])
        self.assertEqual(grants[1]['actions'], member_actions)
        self.assertNotIn('@',grants[0]['subject']);self.assertEqual(grants[0]['session'],'s1')
    def test_concurrent_first_joins_share_ensure_operation_and_route(self):
        with ThreadPoolExecutor(2) as pool: results=list(pool.map(lambda pair:self.request(*pair),[('alice','a'),('bob','b')]))
        self.assertEqual(results[0]['route'],results[1]['route'])
        self.assertEqual(set(b['operation_id'] for p,b in self.calls if p=='/v1/sessions/ensure'),{'ensure1'})
    def test_lost_ensure_reply_reconciles_saved_receipt(self):
        self.drop=True
        with self.assertRaises(Denied):self.request()
        self.assertEqual(json.loads(self.room.internal_sdk_route)['ensure'],'ensure1')
        self.request()
        self.assertEqual(sum(p=='/v1/sessions/ensure' for p,b in self.calls),1)
    def test_guest_and_nonallowlisted_denied_before_remote(self):
        for user in ['Guest','mallory']:
            with self.assertRaises(Denied):self.request(user)
        self.assertFalse(self.calls)
    def test_ban_and_removed_member_recheck_on_every_callback(self):
        self.request();self.request('bob','b1');self.room.banned=['alice']
        with self.assertRaises(Denied):self.request(version='v1')
        self.room.banned=[];self.room.members=['alice']
        self.request('bob','b1','v1')
        grant=[body for path,body in self.calls if path=='/v1/grants'][-1]
        self.assertFalse(grant['approved'])
    def test_unapproved_restricted_user_receives_waiting_grant(self):
        self.room.members=['alice']
        self.request('bob')
        grant=[body for path,body in self.calls if path=='/v1/grants'][-1]
        self.assertFalse(grant['approved'])
        self.assertEqual(grant['role'],'member')
    def test_independent_tab_and_third_device_denied(self):
        self.request();self.request('bob','b')
        self.request('alice','a2')
        with self.assertRaises(Denied):self.request('alice','a1','v1')
        self.assertEqual(len(json.loads(self.room.internal_sdk_route)['endpoints']),2)
    def test_stale_route_cannot_authorize(self):
        self.request()
        with self.assertRaisesRegex(Denied,'scope_mismatch'):self.request(version='forged')
    def test_policy_denials(self):
        for key,value in [('e2ee_enabled',1),('meeting_type','unknown'),('active_capture',True)]:
            old=getattr(self.room,key);setattr(self.room,key,value)
            with self.assertRaisesRegex(Denied,'unsupported_policy'):self.request()
            setattr(self.room,key,old)
        self.assertFalse(self.calls)
    def test_pending_moderation_blocks_grants(self):
        r=copy.deepcopy(self.route);r['pending']=[dict(operation_id='pending',target='bob',kind='ban_subject')];self.room.internal_sdk_route=json.dumps(r)
        with self.assertRaisesRegex(RuntimeError,'moderation_pending'):self.request()
    def test_release_fences_old_activation_and_allows_fresh_rejoin_after_proof(self):
        self.request();original=json.loads(self.room.internal_sdk_route)['endpoints']['alice']['endpoint']
        self.a.release('pilot','a1','v1');self.frappe.db.commit()
        with self.assertRaises(Denied):self.request()
        self.request(activation='a2')
        self.assertNotEqual(json.loads(self.room.internal_sdk_route)['endpoints']['alice']['endpoint'],original)
        with self.assertRaises(Denied):self.a.release('pilot','a1','v1')
    def test_pending_departure_keeps_intent_until_proof_and_blocks_rejoin(self):
        self.request();self.closure_delivered=False;self.a.time.sleep=lambda _:None
        with self.assertRaisesRegex(RuntimeError,'endpoint_closing'):self.a.release('pilot','a1','v1')
        self.frappe.db.commit()
        old=json.loads(self.room.internal_sdk_route)['endpoints']['alice']
        with self.assertRaisesRegex(RuntimeError,'endpoint_closing'):self.request(activation='new')
        self.operations[old['close']]['enforcement']['delivered_at']='proof'
        self.request(activation='new')
        self.assertNotEqual(json.loads(self.room.internal_sdk_route)['endpoints']['alice']['endpoint'],old['endpoint'])
    def test_rollback_disable_keeps_creating_pin(self):
        self.c['enabled']=False
        self.assertEqual(self.request()['route']['backend'],'b')
    def test_changed_live_incarnation_is_not_adopted(self):
        self.request();self.live.update(session='s2',incarnation=2)
        with self.assertRaisesRegex(Denied,'scope_mismatch'):self.request(version='v1')
    def test_client_cannot_supply_subject_or_project(self):
        with self.assertRaises(TypeError):self.a.grant('pilot','a',user='bob')
        with self.assertRaises(TypeError):self.a.grant('pilot','a',project='other')
    def test_legacy_requests_work_before_pilot_schema_migration(self):
        self.frappe.db.has_column = lambda *args: False
        def missing_column(*args): raise AssertionError('pilot field must not be queried before migration')
        self.frappe.db.get_value = missing_column
        self.a.refuse_legacy('ordinary')

    def test_legacy_pilot_refused_nonpilot_passes(self):
        with self.assertRaisesRegex(Denied,'internal_sdk_only'):self.a.refuse_legacy('pilot')
        self.room.internal_sdk_route=None;self.a.refuse_legacy('ordinary')
    def test_existing_signed_in_details_path_preserved_for_nonpilot(self):
        tree=ast.parse((OVERLAY/'suite/meet/api/meeting.py').read_text())
        node=next(n for n in tree.body if isinstance(n,ast.FunctionDef) and n.name=='get_sfu_connection_details')
        node.decorator_list=[]
        scope={'frappe':self.frappe,'MeetRoom':Room,'_':lambda s:s,'_build_sfu_connection_details':lambda room,user:{'legacy-user':user}}
        sys.modules['suite.meet.internal_sdk']=self.a
        exec(compile(ast.Module(body=[node],type_ignores=[]),'actual-meeting-details','exec'),scope)
        with self.assertRaisesRegex(Denied,'internal_sdk_only'):scope['get_sfu_connection_details']('pilot')
        self.frappe.db.commit()
        self.room.internal_sdk_route=None;self.room.can_join=lambda user:True
        self.assertEqual(scope['get_sfu_connection_details']('ordinary'),{'legacy-user':'alice'})
    def test_all_legacy_media_entrypoints_guarded(self):
        tree=ast.parse((OVERLAY/'suite/meet/api/meeting.py').read_text())
        for name in ['join_meeting','get_sfu_connection_details','refresh_sfu_token','get_sfu_presence_preview_token','join_meeting_as_guest','get_approved_guest_connection_details','refresh_guest_sfu_token','register_e2ee_device']:
            node=next(n for n in tree.body if isinstance(n,ast.FunctionDef) and n.name==name)
            self.assertTrue(any(isinstance(n,ast.Call) and isinstance(n.func,ast.Name) and n.func.id=='refuse_legacy' for n in ast.walk(node)),name)
    def test_moderation_waits_for_service_enforcement_receipt(self):
        self.request()
        r=json.loads(self.room.internal_sdk_route)
        r['pending']=[dict(target='bob',kind='ban_subject',operation_id='ban1')]
        self.room.internal_sdk_route=json.dumps(r)
        self.assertEqual(self.a.reconcile_moderation('pilot')['status'],'pending')
        with self.assertRaisesRegex(RuntimeError,'moderation_pending'):self.request()
        self.room.banned=['bob'];self.room.members=['alice']
        self.operations['ban1']['enforcement']['delivered_at']='observed-native-proof'
        self.assertEqual(self.request()['route']['version'],'v1')
        self.assertEqual(json.loads(self.room.internal_sdk_route)['pending'],[])
        with self.assertRaises(Denied):self.request('bob','blocked')
    def test_end_does_not_open_successor_until_service_stop_proof(self):
        self.request()
        self.assertEqual(self.a.end('pilot')['status'],'ending')
        with self.assertRaises(Denied):self.a.next_call('pilot')
        self.frappe.db.commit()
        with self.assertRaises(Denied):self.request()
        self.live['status']='ended'
        self.assertEqual(self.a.end('pilot')['status'],'ended');self.frappe.db.commit()
        self.a.next_call('pilot');self.frappe.db.commit()
        successor=json.loads(self.room.internal_sdk_route)
        self.assertNotEqual(successor['version'],'v1')
        self.assertEqual(successor['history'][0]['session'],'s1')
        self.assertFalse(successor['endpoints'])
    def test_credential_file_permissions_and_secret_never_public(self):
        with tempfile.TemporaryDirectory() as directory:
            file=pathlib.Path(directory)/'credential.json'
            file.write_text(json.dumps(dict(id='p',secret='synthetic-test-secret')))
            self.c['credential_file']=str(file)
            os.chmod(file,0o644)
            with self.assertRaisesRegex(Denied,'private_credential_required'):self.real_authority(self.route)
            os.chmod(file,0o600)
            authority=self.real_authority(self.route)
            self.assertEqual(authority.secret,'synthetic-test-secret')
            file.unlink();file.symlink_to(pathlib.Path(directory)/'missing')
            with self.assertRaisesRegex(Denied,'private_credential_required'):self.real_authority(self.route)
    def test_model_allows_approved_allowlist_addition_but_forbids_removal(self):
        previous=Room();previous.members=[types.SimpleNamespace(user='alice')];previous.banned_users=[]
        previous.internal_sdk_route=self.room.internal_sdk_route
        current=copy.deepcopy(previous);current.members.append(types.SimpleNamespace(user='bob'))
        current.is_new=lambda:False;current.get_doc_before_save=lambda:previous
        self.a.validate_room(current)
        current.members=[]
        with self.assertRaisesRegex(Denied,'use_internal_sdk_moderation'):self.a.validate_room(current)
    def test_model_does_not_accept_client_flags_for_route_ownership(self):
        current=Room();current.internal_sdk_route=self.room.internal_sdk_route
        current.is_new=lambda:True;current.flags=types.SimpleNamespace(internal_sdk_create=True)
        with self.assertRaisesRegex(Denied,'server_owned_route'):self.a.validate_room(current)
    def test_remove_revokes_admission_without_banning_and_waits_for_receipt(self):
        self.request();self.request('bob','b1');self.local.user='alice';self.moderation_delivered=True
        self.assertEqual(self.a.moderate('pilot','bob','remove_participant')['status'],'enforced')
        self.assertNotIn('bob',self.room.members);self.assertNotIn('bob',self.room.banned)
        with self.assertRaises(Denied):self.request('bob','b1','v1')
        self.request('bob','new')
        grant=[body for path,body in self.calls if path=='/v1/grants'][-1]
        self.assertFalse(grant['approved'])
    def test_nonhost_cannot_remove_or_approve(self):
        self.local.user='bob'
        with self.assertRaises(Denied):self.a.moderate('pilot','alice','remove_participant')
        self.frappe.db.commit()
        with self.assertRaises(Denied):self.a.approve('pilot','alice')
        self.assertFalse(self.calls)
    def test_malformed_credential_exception_does_not_chain_secret_json(self):
        with tempfile.TemporaryDirectory() as directory:
            file=pathlib.Path(directory)/'credential.json'
            file.write_text('{"secret":"SYNTHETIC_PRIVATE_VALUE", broken');file.chmod(0o600)
            self.c['credential_file']=str(file)
            try:self.real_authority(self.route)
            except Denied as error:
                self.assertIsNone(error.__context__)
            else:self.fail('Malformed credential accepted')
    def test_symlink_credential_ancestor_is_refused(self):
        with tempfile.TemporaryDirectory() as directory:
            root=pathlib.Path(directory);private=root/'private';private.mkdir(mode=0o700)
            file=private/'credential.json';file.write_text(json.dumps(dict(id='p',secret='synthetic')));file.chmod(0o600)
            (root/'alias').symlink_to(private,target_is_directory=True)
            self.c['credential_file']=str(root/'alias/credential.json')
            with self.assertRaisesRegex(Denied,'private_credential_required'):self.real_authority(self.route)
    def test_api_and_signaling_endpoints_validate_independently_with_prefixes(self):
        self.assertEqual(self.a.endpoint('https://media.example/pilot/'),'https://media.example/pilot')
        self.assertEqual(self.a.endpoint('wss://media.example/pilot/signal',True),'wss://media.example/pilot/signal')
        for value,signal in [('https://media.example',True),('wss://media.example/signal',False),('https://user:pass@media.example',False),('https://media.example?secret=x',False),('ws://media.example/signal',True)]:
            with self.assertRaises(Denied):self.a.endpoint(value,signal)
    def test_credential_id_must_match_project(self):
        with tempfile.TemporaryDirectory() as directory:
            file=pathlib.Path(directory)/'credential.json'
            file.write_text(json.dumps(dict(id='other',secret='synthetic')));file.chmod(0o600)
            self.c['credential_file']=str(file)
            with self.assertRaisesRegex(Denied,'scope_mismatch'):self.real_authority(self.route)
    def test_concurrent_reconciliation_and_next_call_cannot_clear_newer_pending(self):
        self.request()
        r=json.loads(self.room.internal_sdk_route)
        r['pending']=[dict(target='bob',kind='ban_subject',operation_id='ban1')]
        self.room.internal_sdk_route=json.dumps(r)
        self.a.reconcile_moderation('pilot')
        self.operations['ban1']['enforcement']['delivered_at']='proof'
        with ThreadPoolExecutor(2) as pool:
            results=list(pool.map(lambda _:self.request(),range(2)))
        self.assertEqual(len(results),2)
        with self.assertRaisesRegex(Denied,'route_unavailable'):self.a.next_call('pilot')
    def test_public_response_has_no_server_config_or_credential(self):
        response=json.dumps(self.request())
        for forbidden in ['credential_file','secret','site_uuid','users']:
            self.assertNotIn(forbidden,response)

if __name__=='__main__':unittest.main()
