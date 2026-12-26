"""Operator-only custody receipts. They are never ledger quantities or baselines."""
import hashlib
import hmac
import json
import os
from pathlib import Path
import frappe
from frappe.utils import get_datetime
from flock_control.authority.operations import ControlError, digest, insert, lock
from flock_control.metering import receipts


def authenticate(authorization):
    try:
        credentials=json.loads(Path(os.environ['FLOCK_DATA_DIR'],'metering-operators.json').read_text())
    except FileNotFoundError as exc:
        raise ControlError('invalid_operator_credentials') from exc
    scheme, _, token=authorization.partition(' ')
    if scheme!='Bearer' or not token.startswith('jbop_'): raise ControlError('invalid_operator_credentials')
    hashed=hashlib.sha256(token.encode()).hexdigest()
    fleet=Path(os.environ['FLOCK_DATA_DIR'],'fleet-secret').read_text().strip()
    if hmac.compare_digest(token,fleet): raise ControlError('invalid_operator_credentials')
    for identity, saved in credentials.items():
        if identity and hmac.compare_digest(hashed,saved): return identity
    raise ControlError('invalid_operator_credentials')


def quarantine(request,operator):
    from flock_control.metering import ledger
    raw=request.get('checkpoint'); reason=request.get('reason'); recovery=request.get('recovery')
    if not operator or not isinstance(raw,str) or not isinstance(reason,str) or not reason.strip() or len(reason)>1000:
        raise ControlError('invalid_request')
    b=json.loads(raw)
    gid=digest([b['project'],b['source_id'],b['boot_id'],b['execution_generation'],b['leg_type']])
    ledger.uint(b['sequence'])
    identity=digest([gid,b['sequence']])
    payload_digest=hashlib.sha256(raw.encode()).hexdigest()
    version = lock(b['project'])
    prior = receipts.replay(b, identity, receipts.load((identity,)).get(identity))
    if prior is None:
        frappe.db.savepoint('quarantine_validation')
        try:
            ledger.accept(b)
        except ControlError as error:
            rejected=error.code
        else:
            raise ControlError('checkpoint_is_valid')
        finally:
            frappe.db.rollback(save_point='quarantine_validation')
        if rejected == 'counter_reset_requires_generation':
            previous=frappe.db.sql("SELECT sequence,cumulative,window_end FROM `tabUsage Ledger Entry` WHERE usage_generation=%s ORDER BY CAST(sequence AS UNSIGNED) DESC LIMIT 1",(gid,),as_dict=True)
            high=dict(sequence=previous[0].sequence,cumulative=previous[0].cumulative,window_end=str(previous[0].window_end)) if previous else None
            if (not isinstance(recovery,dict) or set(recovery)!={'rejection_code','fixing_commit','payload_sha256','prior_high_water'}
                or recovery.get('rejection_code')!=rejected
                or recovery.get('fixing_commit')!='cd241301a8e3ce30318202480c900de5b1580557'
                or recovery.get('payload_sha256')!=payload_digest or not high or recovery.get('prior_high_water')!=high
                or b['leg_type']!='duration' or not b['source_id'].startswith('connection-'+b['connection']+'-duration-')):
                raise ControlError('invalid_reset_recovery_evidence')
        elif recovery is not None:
            raise ControlError('unexpected_recovery_evidence')
        elif rejected not in ('ambiguous_window','reversed_window','outside_authority','unbounded_liveness','usage_rate_exceeded'):
            raise ControlError('checkpoint_not_quarantinable')
        connection=frappe.get_doc('Connection Intent',b['connection'])
        if connection.project!=b['project'] or connection.generation!=b['execution_generation']:
            raise ControlError('scope_mismatch')
        periods=sorted({get_datetime(b[k]).strftime('%Y-%m') for k in ('window_start','window_end')})
        insert('Usage Quarantine Receipt',identity,project=b['project'],session=connection.session,connection=connection.name,
               checkpoint_identity=identity,payload=raw,payload_digest=payload_digest,request_digest=digest(b),
               recovery_evidence=json.dumps(recovery,sort_keys=True) if recovery is not None else None,
               rejection_reason=rejected,operator_identity=operator,operator_reason=reason,periods=json.dumps(periods))
        frappe.db.set_value('Project', b['project'], 'resource_version', version + 1)
    receipt=frappe.db.get_value('Usage Quarantine Receipt',identity,['payload_digest','operator_identity','operator_reason','recovery_evidence'],as_dict=True)
    if not receipt: raise ControlError('checkpoint_already_accepted')
    if receipt.payload_digest!=payload_digest or receipt.operator_identity!=operator or receipt.operator_reason!=reason or json.loads(receipt.recovery_evidence or 'null')!=recovery:
        raise ControlError('quarantine_conflict')
    return receipts.quarantined(identity)


def visible(project,period=None,session=None):
    filters=dict(project=project)
    if session: filters['session']=session
    rows=frappe.get_all('Usage Quarantine Receipt',filters=filters,fields=['name','payload','payload_digest','rejection_reason','operator_identity','operator_reason','periods','recovery_evidence'])
    result=[]
    for r in sorted(rows,key=lambda r:r.name):
        if period is not None and period not in json.loads(r.periods): continue
        checkpoint=json.loads(r.payload)
        identity={key:checkpoint[key] for key in ('source_id','boot_id','execution_generation','leg_type','sequence','window_start','window_end')}
        result.append(dict(receipt=r.name,payload_digest=r.payload_digest,rejection_reason=r.rejection_reason,
                           operator_identity=r.operator_identity,operator_reason=r.operator_reason,
                           quantity='0',disposition='quarantined',waived=True,**(dict(recovery=json.loads(r.recovery_evidence)) if r.recovery_evidence else {}),**identity))
    return result
