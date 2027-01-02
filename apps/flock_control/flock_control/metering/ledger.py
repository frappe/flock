"""Trusted cumulative checkpoints, serialized with authority operations.
No commit or external I/O in callbacks. Quantities retain exact integer octets or eligible connected milliseconds.
"""
import json
import re
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from itertools import pairwise
from zoneinfo import ZoneInfo
import frappe
from frappe.utils import get_datetime, get_system_timezone
from flock_control.authority.operations import ControlError, canonical, digest, execute, insert, lock as lock_project
from flock_control.metering import receipts


OCTET_UNITS = ('inner_transport_octets', 'sfu_egress_octets')

def _append_checkpoint_document(kind, name, **fields):
    """Insert validated internal checkpoint rows, without generic Desk lifecycle.

    These schemas have no creation hooks. All scope, authority, immutability,
    identity and counter validation is performed by accept under the
    Project lock. db_insert still supplies audit fields and enforces unique keys;
    it neither ignores duplicates nor commits. Public revision/receipt creation
    continues through the ordinary document API.
    """
    if kind not in ('Usage Generation', 'Usage Sequence', 'Usage Ledger Entry'):
        raise ValueError('unsupported_checkpoint_document')
    doc = frappe.get_doc(dict(doctype=kind, name=name, **fields))
    doc.db_insert()
    return doc


def uint(value):
    if not isinstance(value,str) or not re.fullmatch(r'0|[1-9][0-9]{0,19}',value):
        raise ControlError('invalid_counter')
    if int(value)>2**64-1: raise ControlError('invalid_counter')
    return int(value)


def _period(value):
    if not isinstance(value,str) or not re.fullmatch(r'[0-9]{4}-(0[1-9]|1[0-2])',value): raise ControlError('invalid_period')
    return value


def _duration_observations(b, start, end):
    observations=b.get('observations')
    if observations is None:
        if end-start>timedelta(seconds=1): raise ControlError('unbounded_liveness')
        return
    if not isinstance(observations,list) or not 2<=len(observations)<=32 or end-start>timedelta(seconds=10):
        raise ControlError('unbounded_liveness')
    try: points=[get_datetime(p) for p in observations]
    except (TypeError, ValueError) as exc: raise ControlError('unbounded_liveness') from exc
    if points[0]!=start or points[-1]!=end or any(not timedelta(0)<hi-lo<=timedelta(seconds=1) for lo,hi in pairwise(points)):
        raise ControlError('unbounded_liveness')


def _seals(project,period):
    return frappe.get_all('Usage Revision',filters=dict(project=project,period=period,sealed=1),fields=['payload'])


def _checkpoint_values(b):
    for field in ('project','connection','source_id','boot_id','execution_generation'):
        value=b.get(field)
        if not isinstance(value,str) or not 1<=len(value)<=140:
            raise ControlError('invalid_request')
    gid=digest([b['project'],b['source_id'],b['boot_id'],b['execution_generation'],b['leg_type']])
    seq=uint(b['sequence']); total=uint(b['cumulative'])
    if seq==0 or b['leg_type'] not in ('direct','turn','sfu_egress','duration','caption','transcription','recording'): raise ControlError('invalid_counter')
    return gid,seq,total


def _prefetch(checkpoints, cache):
    """Bounded, request-local reads under the already held Project lock.

    Malformed later checkpoints are left to ordered validation. Missing rows
    fall through to the existing scope checks; no metadata is shared by requests.
    """
    candidates=[]; gids=[]; candidate_identities=[]
    for b in checkpoints:
        try: gid,_,_=_checkpoint_values(b)
        except (ControlError,KeyError,TypeError,ValueError): continue
        candidates.append(b); gids.append(gid); candidate_identities.append(digest([gid, b['sequence']]))
    identities = tuple(dict.fromkeys(candidate_identities))
    cache['receipts'] = receipts.load(identities)
    fresh_candidates=[b for b,identity in zip(candidates,candidate_identities,strict=True) if identity not in cache['receipts']]
    gids=list(dict.fromkeys(gids)); names=list({b['connection'] for b in candidates})
    def rows(kind, names, fields):
        return frappe.get_all(kind,filters=dict(name=['in',names]),fields=fields) if names else []
    connections={r.name:r for r in rows('Connection Intent',names,['name','project','session','generation','creation','created_utc','expires_at'])}
    for name,row in connections.items(): cache[('connection',name)]=row
    for row in rows('Session',list({c.session for c in connections.values()}),['name','project']): cache[('session',row.name)]=row
    assignments={(connections[b['connection']].session,b['execution_generation']):digest([b['project'],connections[b['connection']].session,b['execution_generation']]) for b in candidates if b['connection'] in connections}
    found={r.name for r in rows('Execution Assignment',list(assignments.values()),['name'])}
    for key,name in assignments.items(): cache[('assignment',*key)]=name in found
    for gid in gids: cache[('generation',gid)]=False; cache[('previous',gid)]=[]
    for row in rows('Usage Generation',gids,['name','connection','session']):
        cache[('generation',row.name)]=True; cache[('generation_doc',row.name)]=row
    if gids:
        marks=','.join(['%s']*len(gids))
        heads=frappe.db.sql(f"""SELECT usage_generation,MAX(CAST(sequence AS UNSIGNED))
            FROM `tabUsage Ledger Entry` WHERE usage_generation IN ({marks})
            GROUP BY usage_generation""",tuple(gids))
        previous=[]
        if heads:
            pairs=','.join(['(%s,%s)']*len(heads))
            previous=frappe.db.sql(f"""SELECT usage_generation,sequence,cumulative,window_end,disposition,reason
                FROM `tabUsage Ledger Entry` WHERE (usage_generation,sequence) IN ({pairs})""",
                tuple(value for gid,seq in heads for value in (gid,str(seq))),as_dict=True)
        for row in previous: cache[('previous',row.usage_generation)]=[row]
    for name in names: cache[('quarantine',name)]=[]
    if names:
        project=checkpoints[0]['project']
        for row in frappe.get_all('Usage Quarantine Receipt',filters=dict(project=project,connection=['in',names]),fields=['connection','payload']):
            cache[('quarantine',row.connection)].append(row)
        periods=[]
        for b in fresh_candidates:
            try:
                end_dt=get_datetime(b['window_end'])
                if end_dt is None: continue
                period=end_dt.strftime('%Y-%m')
            except (AttributeError,KeyError,TypeError,ValueError): continue
            if period not in periods: periods.append(period)
        for period in periods: cache[('seals',period)]=[]
        if periods:
            for row in frappe.get_all('Usage Revision',filters=dict(project=project,period=['in',periods],sealed=1),fields=['period','payload']):
                cache[('seals',row.period)].append(row)
        unwaived=[b for b in fresh_candidates if not b.get('waived')]
        caption_conns=list({b['connection'] for b in unwaived if b['leg_type']=='caption'})
        if caption_conns:
            for conn in caption_conns: cache[('caption_sum',conn)]=0
            c_marks=','.join(['%s']*len(caption_conns))
            for conn,total in frappe.db.sql(
                f"""SELECT connection, COALESCE(SUM(CAST(quantity AS DECIMAL(65, 0))), 0)
                    FROM `tabUsage Ledger Entry`
                    WHERE project=%s AND connection IN ({c_marks}) AND leg_type='caption' AND disposition='measured'
                    GROUP BY connection""",
                (project,*caption_conns),
            ):
                cache[('caption_sum',conn)]=int(total or 0)
        octet_pairs=list({(b['connection'],b['leg_type']) for b in unwaived if b['leg_type'] in ('direct','turn','sfu_egress')})
        if octet_pairs:
            for conn,leg in octet_pairs: cache[('octet_sum',conn,leg)]=0
            o_conns=list({conn for conn,_ in octet_pairs})
            o_marks=','.join(['%s']*len(o_conns))
            for conn,leg,total in frappe.db.sql(
                f"""SELECT connection, leg_type, COALESCE(SUM(CAST(quantity AS DECIMAL(65, 0))), 0)
                    FROM `tabUsage Ledger Entry`
                    WHERE project=%s AND connection IN ({o_marks}) AND leg_type IN ('direct','turn','sfu_egress') AND disposition='measured'
                    GROUP BY connection, leg_type""",
                (project,*o_conns),
            ):
                cache[('octet_sum',conn,leg)]=int(total or 0)

    intervals=[]
    for b in candidates:
        if b['leg_type']!='duration': continue
        try:
            start,end=get_datetime(b['window_start']),get_datetime(b['window_end'])
            if start<=end:
                _duration_observations(b,start,end)
                intervals.append((start,end,b['connection']))
        except (ControlError,KeyError,TypeError,ValueError): continue
    if intervals:
        try: lo=min(i[0] for i in intervals); hi=max(i[1] for i in intervals)
        except TypeError: return
        if hi-lo<=timedelta(seconds=60):
            connections=list({i[2] for i in intervals})
            for connection in connections: cache[('intervals',connection)]=[]
            for row in frappe.get_all('Usage Ledger Entry',filters=dict(project=checkpoints[0]['project'],connection=['in',connections],leg_type='duration',disposition='measured',window_start=['<',hi],window_end=['>',lo]),fields=['connection','window_start','window_end']):
                cache[('intervals',row.connection)].append(row)


def accept(b):
    values = _checkpoint_values(b)
    version = lock_project(b['project'])
    result, written = _accept(b, values, {}, _append_checkpoint_document)
    if written:
        frappe.db.set_value('Project', b['project'], 'resource_version', version + 1)
    return result


def _accept(b, values, cache, write):
    def cached(key, load):
        if key not in cache: cache[key] = load()
        return cache[key]
    project=b['project']; gid,seq,total=values
    identity = digest([gid, b['sequence']])
    projected = cache.get('receipts')
    existing = (receipts.load((identity,)) if projected is None else projected).get(identity)
    result = receipts.replay(b, identity, existing)
    if result is not None:
        return result, False
    unit={'sfu_egress':'sfu_egress_octets','duration':'connected_milliseconds','caption':'caption_audio_samples','transcription':'transcription_audio_samples','recording':'recording_milliseconds'}.get(b['leg_type'],'inner_transport_octets')
    try: start,end=get_datetime(b['window_start']),get_datetime(b['window_end'])
    except (KeyError,TypeError,ValueError) as exc: raise ControlError('ambiguous_window') from exc
    if start is None or end is None or end<start or start.strftime('%Y-%m')!=end.strftime('%Y-%m'): raise ControlError('ambiguous_window')
    period=end.strftime('%Y-%m')
    duration=b['leg_type']=='duration'
    if duration: _duration_observations(b,start,end)
    try:
        connection=cached(('connection',b['connection']),lambda:frappe.get_doc('Connection Intent',b['connection']))
        session=cached(('session',connection.session),lambda:frappe.get_doc('Session',connection.session))
    except frappe.DoesNotExistError as exc:
        raise ControlError('scope_mismatch') from exc
    assignment=cached(('assignment',connection.session,b['execution_generation']),lambda:frappe.db.exists('Execution Assignment',digest([project,connection.session,b['execution_generation']])))
    if connection.project!=project or connection.generation!=b['execution_generation'] or not assignment or session.project!=project:
        raise ControlError('scope_mismatch')
    now_utc=datetime.now(UTC).replace(tzinfo=None)
    if end>get_datetime(connection.expires_at) or end>now_utc+timedelta(seconds=60): raise ControlError('outside_authority')
    if getattr(connection, 'created_utc', None):
        created_utc=get_datetime(connection.created_utc)
    else:
        created_utc=get_datetime(connection.creation).replace(tzinfo=ZoneInfo(get_system_timezone())).astimezone(UTC).replace(tzinfo=None)
    if start<created_utc-timedelta(seconds=60): raise ControlError('outside_authority')
    has_generation=bool(cached(('generation',gid),lambda:frappe.db.exists('Usage Generation',gid)))
    if has_generation:
        g=cached(('generation_doc',gid),lambda:frappe.get_doc('Usage Generation',gid))
        if g.connection!=connection.name or g.session!=session.name: raise ControlError('scope_mismatch')
        rows=cached(('previous',gid),lambda:frappe.db.sql("""SELECT sequence,cumulative,window_end,disposition,reason FROM `tabUsage Ledger Entry`
            WHERE usage_generation=%s ORDER BY CAST(sequence AS UNSIGNED) DESC LIMIT 1""", (gid,), as_dict=True))
    else:
        rows=[]
    previous=rows[0] if rows else None
    quantity=total
    if previous:
        if previous.disposition=='waived' and previous.reason in ('gateway_restart','unprovable_close_tail'):
            raise ControlError('source_closed')
        if seq<int(previous.sequence): quantity=0
        elif total<int(previous.cumulative): raise ControlError('counter_reset_requires_generation')
        else:
            quantity=total-int(previous.cumulative)
            if end<get_datetime(previous.window_end): raise ControlError('reversed_window')
    if duration:
        intervals=cache.get(('intervals',connection.name))
        if intervals is None:
            intervals=frappe.get_all('Usage Ledger Entry',filters=dict(project=project,connection=connection.name,leg_type='duration',disposition='measured',window_start=['<',end],window_end=['>',start]),fields=['window_start','window_end'])
        intervals=[*intervals,*cache.get(('pending_intervals',connection.name),[])]
        covered=sorted((max(start,get_datetime(r.window_start)),min(end,get_datetime(r.window_end))) for r in intervals if get_datetime(r.window_start)<end and get_datetime(r.window_end)>start)
        cursor=start; quantity=0
        for lo,hi in covered:
            if lo>cursor: quantity+=(lo-cursor)//timedelta(milliseconds=1)
            cursor=max(cursor,hi)
        quantity+=max(0,(end-cursor)//timedelta(milliseconds=1))
    quarantined=cached(('quarantine',connection.name),lambda:frappe.get_all('Usage Quarantine Receipt',filters=dict(project=project,connection=connection.name),fields=['payload']))
    floors=[json.loads(r.payload) for r in quarantined]
    floors=[r for r in floors if digest([r['project'],r['source_id'],r['boot_id'],r['execution_generation'],r['leg_type']])==gid]
    if floors:
        floor_sequence=max(int(r['sequence']) for r in floors)
        floor_cumulative=max(int(r['cumulative']) for r in floors)
        if seq<floor_sequence: quantity=0
        elif total<floor_cumulative: raise ControlError('counter_reset_requires_generation')
        else: quantity=min(quantity,total-floor_cumulative)
    waived=b.get('waived',False) or bool(cached(('seals',period),lambda:_seals(project,period)))
    reason=b.get('reason','unprovable_tail') if b.get('waived') else 'late_after_seal' if waived else ''
    if not waived:
        elapsed=max(0.0,(min(end,now_utc+timedelta(seconds=60))-created_utc).total_seconds())
        if b['leg_type']=='caption':
            max_delta=int(24_000*((end-start).total_seconds()+12.0))
            max_conn_samples=int(24_000*(elapsed+12.0)*2)
            existing_caption=cached(('caption_sum',connection.name),lambda:int(frappe.db.sql(
                """SELECT COALESCE(SUM(CAST(quantity AS DECIMAL(65, 0))), 0) FROM `tabUsage Ledger Entry`
                   WHERE project=%s AND connection=%s AND leg_type='caption' AND disposition='measured'""",
                (project,connection.name))[0][0] or 0))
            if quantity>max_delta or (not floors and total>max_conn_samples) or existing_caption+quantity>max_conn_samples:
                raise ControlError('usage_rate_exceeded')
        elif b['leg_type'] in ('direct','turn','sfu_egress'):
            max_conn_octets=int(50_000_000*(elapsed+60.0))
            existing_octets=cached(('octet_sum',connection.name,b['leg_type']),lambda:int(frappe.db.sql(
                """SELECT COALESCE(SUM(CAST(quantity AS DECIMAL(65, 0))), 0) FROM `tabUsage Ledger Entry`
                   WHERE project=%s AND connection=%s AND leg_type=%s AND disposition='measured'""",
                (project,connection.name,b['leg_type']))[0][0] or 0))
            if (not floors and total>max_conn_octets) or existing_octets+quantity>max_conn_octets:
                raise ControlError('usage_rate_exceeded')
    if waived: quantity=0
    request_digest = digest(b)
    disposition = 'waived' if waived else 'measured'
    result = receipts.accepted(identity, str(quantity), disposition)
    if not has_generation:
        generation=write('Usage Generation',gid,project=project,session=session.name,connection=connection.name,source_id=b['source_id'],boot_id=b['boot_id'],execution_generation=b['execution_generation'],leg_type=b['leg_type'])
        cache[('generation',gid)]=True
        cache[('generation_doc',gid)]=generation
    write('Usage Sequence', identity, generation=gid, sequence=b['sequence'],
          request_digest=request_digest, accepted_quantity=str(quantity), accepted_disposition=disposition)
    write('Usage Ledger Entry',identity,project=project,session=session.name,connection=connection.name,leg_type=b['leg_type'],execution_generation=b['execution_generation'],usage_generation=gid,sequence=b['sequence'],quantity=str(quantity),cumulative=b['cumulative'],unit=unit,window_start=start,window_end=end,period=period,disposition='waived' if waived else 'measured',reason=reason)
    if not waived:
        if b['leg_type']=='caption':
            cache[('caption_sum',connection.name)]=cache[('caption_sum',connection.name)]+quantity
        elif b['leg_type'] in ('direct','turn','sfu_egress'):
            cache[('octet_sum',connection.name,b['leg_type'])]=cache[('octet_sum',connection.name,b['leg_type'])]+quantity
    if not previous or seq>int(previous.sequence):
        cache[('previous',gid)]=[frappe._dict(sequence=b['sequence'],cumulative=b['cumulative'],window_end=end,disposition='waived' if waived else 'measured',reason=reason)]
    if projected is not None:
        projected[identity] = (request_digest, result)
    return result, True

def revision(b, seal=False):
    project=b['project']; period=_period(b['period'])
    def apply():
        from flock_control.metering.quarantine import visible
        quarantines=visible(project,period=period)
        seals=_seals(project,period)
        if seals:
            result=json.loads(seals[0].payload)
            captured={r['receipt'] for r in result.get('quarantine_receipts',[])}
            appended=[r for r in quarantines if r['receipt'] not in captured]
            if appended: result['quarantine_appendix']=dict(sealed_revision=result['revision'],receipts=appended,quantity='0')
            return result
        totals = frappe.db.sql(
            """SELECT unit,
                CAST(COALESCE(SUM(CAST(quantity AS DECIMAL(65, 0))), 0) AS CHAR) AS total_qty,
                SUM(CASE WHEN disposition='waived' THEN 1 ELSE 0 END) AS waived_count,
                SUM(CASE WHEN quantity IS NULL OR quantity = ''
                    OR BINARY quantity != CAST(CAST(quantity AS DECIMAL(65, 0)) AS CHAR)
                    THEN 1 ELSE 0 END) AS bad_count
            FROM `tabUsage Ledger Entry`
            WHERE project=%s AND period=%s
            GROUP BY unit""",
            (project, period),
            as_dict=True,
        )
        if any(int(r.bad_count or 0) > 0 for r in totals):
            raise ControlError('ledger_corrupt')
        by_unit = {r.unit: int(r.total_qty or 0) for r in totals}
        waived_records = sum(int(r.waived_count or 0) for r in totals)
        quantity = sum(v for u, v in by_unit.items() if u in OCTET_UNITS)
        milliseconds = by_unit.get('connected_milliseconds', 0)
        Entry = frappe.qb.DocType('Usage Ledger Entry')
        entry_names = [
            r.name
            for r in (
                frappe.qb.from_(Entry)
                .select(Entry.name)
                .where((Entry.project == project) & (Entry.period == period))
                .orderby(Entry.name)
                .run(as_dict=True)
            )
        ]
        result=dict(project=project,period=period,quantity=str(quantity),waived_records=waived_records,sealed=seal,tariff='synthetic-v1',synthetic_amount=str(Decimal(quantity)*Decimal('0.000000003')),entries=entry_names)
        if quarantines: result['quarantine_receipts']=quarantines
        result['connected_milliseconds']=str(milliseconds)
        caption_samples=by_unit.get('caption_audio_samples', 0)
        result['caption_audio_samples']=str(caption_samples)
        transcription_samples=by_unit.get('transcription_audio_samples', 0)
        if transcription_samples:
            result['transcription_audio_samples']=str(transcription_samples)
        result['commercial_units']=dict(caption_audio_seconds=format(Decimal(caption_samples)/Decimal(24000),'f'),outbound_gb=format(Decimal(quantity)/Decimal(10**9),'f'),connection_minutes=format(Decimal(milliseconds)/Decimal(60000),'f'))
        recording_ms=by_unit.get('recording_milliseconds', 0)
        if recording_ms:
            result['recording_milliseconds']=str(recording_ms)
            result['commercial_units']['recording_seconds']=format(Decimal(recording_ms)/Decimal(1000),'f')
        if transcription_samples:
            result['commercial_units']['transcription_audio_seconds']=format(Decimal(transcription_samples)/Decimal(24000),'f')
        result['revision']=digest(result)
        insert('Usage Revision',digest([project,period,b['operation_id']]),project=project,period=period,sealed=int(seal),payload=canonical(result))
        return result
    return execute(project,b['operation_id'],dict(kind='usage_seal' if seal else 'usage_revision',payload=b),None,apply)


def dispatch(method,b):
    if method=='usage-retirement': return retirement(b)
    if method=='usage-evidence': return evidence(b)
    if method=='usage-checkpoint': return accept(b)
    if method=='usage-checkpoints': return accept_batch(b)
    return revision(b,seal=method=='usage-seal')


def accept_batch(b):
    """Accept an ordered prefix, with unchanged per-checkpoint custody rules.

    The WSGI boundary commits this prefix before returning any acknowledgement.
    No later checkpoint is attempted after a rejection, including quarantine.
    Keep one Project per request so transactions cannot acquire Project locks
    in conflicting orders across concurrent gateway deliveries.
    """
    checkpoints=b.get('checkpoints')
    if (not isinstance(checkpoints,list) or not 1<=len(checkpoints)<=128 or
        any(not isinstance(row,dict) or not isinstance(row.get('project'),str) for row in checkpoints) or
        len({row['project'] for row in checkpoints})!=1):
        raise ControlError('invalid_request')
    results=[]; cache={}; pending={}; advances=0
    project = checkpoints[0]['project']
    try:
        _checkpoint_values(checkpoints[0])
        version = lock_project(project)
    except ControlError as error:
        return dict(results=[],error=dict(code=error.code))
    _prefetch(checkpoints,cache)
    now_str=frappe.utils.now()
    user=frappe.session.user
    def write(kind, name, **fields):
        row=dict(name=name,creation=now_str,modified=now_str,owner=user,modified_by=user,docstatus=0,idx=0,**fields)
        if kind=='Usage Ledger Entry':
            if isinstance(row.get('window_start'),datetime): row['window_start']=str(row['window_start'])
            if isinstance(row.get('window_end'),datetime): row['window_end']=str(row['window_end'])
            if fields['leg_type']=='duration' and fields['disposition']=='measured':
                cache.setdefault(('pending_intervals',fields['connection']),[]).append(frappe._dict(window_start=fields['window_start'],window_end=fields['window_end']))
        pending.setdefault(kind,[]).append(row)
        return frappe._dict(row)
    def finish(error=None):
        for kind in ('Usage Generation','Usage Sequence','Usage Ledger Entry'):
            rows=pending.get(kind)
            if not rows: continue
            fields=tuple(rows[0])
            frappe.db.bulk_insert(kind,fields=fields,values=[tuple(row.get(key) for key in fields) for row in rows])
        if advances:
            frappe.db.set_value('Project', project, 'resource_version', version + advances)
        return dict(results=results,**(dict(error=dict(code=error.code)) if error else {}))
    for checkpoint in checkpoints:
        try:
            result, written = _accept(checkpoint, _checkpoint_values(checkpoint), cache, write)
            advances += written
            results.append(result)
        except ControlError as error:
            return finish(error)
    return finish()


def accumulate(totals, latest, row):
    leg_type = row['leg_type']
    totals[leg_type] = totals.get(leg_type, 0) + int(row['quantity'])
    previous = latest.get(row['usage_generation'])
    if previous is None or int(row['sequence']) > int(previous['sequence']):
        latest[row['usage_generation']] = dict(
            leg_type=leg_type,
            sequence=row['sequence'],
            cumulative=row['cumulative'],
            window_end=row['window_end'],
        )
    return int(row['disposition'] == 'waived')


def evidence(b):
    """Private fleet diagnostic export; no backend or participant exposure."""
    if frappe.db.get_value('Session',b['session'],'project')!=b['project']: raise ControlError('scope_mismatch')
    leg_totals = {}
    latest = {}
    waived = 0
    last_name = ''
    page_size = 2000
    Entry = frappe.qb.DocType('Usage Ledger Entry')
    while True:
        chunk = (
            frappe.qb.from_(Entry)
            .select(Entry.name, Entry.leg_type, Entry.quantity, Entry.disposition, Entry.usage_generation, Entry.sequence, Entry.cumulative, Entry.window_end)
            .where((Entry.project == b['project']) & (Entry.session == b['session']) & (Entry.name > last_name))
            .orderby(Entry.name)
            .limit(page_size)
            .run(as_dict=True)
        )
        if not chunk:
            break
        for row in chunk:
            waived += accumulate(leg_totals, latest, row)
        last_name = chunk[-1]['name']
        if len(chunk) < page_size:
            break
    archived = frappe.get_all('Usage Evidence Archive', filters=dict(project=b['project'], session=b['session']), pluck='payload')
    for payload in archived:
        waived += accumulate(leg_totals, latest, json.loads(payload))
    watermarks=[dict(generation=k,leg_type=r['leg_type'],sequence=r['sequence'],cumulative=r['cumulative'],window_end=str(r['window_end'])) for k,r in latest.items()]
    from flock_control.metering.quarantine import visible
    return dict(
        caption_audio_samples=str(leg_totals.get('caption', 0)),
        quarantine_receipts=visible(b["project"],session=b["session"]),
        watermarks=watermarks,
        connected_milliseconds=str(leg_totals.get('duration', 0)),
        direct=str(leg_totals.get('direct', 0)),
        turn=str(leg_totals.get('turn', 0)),
        sfu_egress=str(leg_totals.get('sfu_egress', 0)),
        waived=waived,
    )


def retirement(b):
    """Read-only fleet confirmation; quarantine retains local sequence custody.

    A terminal ledger row proves committed acceptance even when the gateway has
    already reclaimed its acknowledged payload. Never infer it from age alone.
    """
    sources=b.get('sources')
    if not isinstance(sources,list) or not 1<=len(sources)<=128:
        raise ControlError('invalid_request')
    parsed=[]
    for row in sources:
        try:
            identity=json.loads(row['identity'])
            if not isinstance(identity,list) or len(identity)!=5 or any(not isinstance(v,str) or not 1<=len(v)<=140 for v in identity): raise ValueError()
            uint(row['sequence'])
        except (KeyError, TypeError, ValueError) as exc:
            raise ControlError('invalid_request') from exc
        parsed.append((row,identity,digest(identity)))
    gids=list(dict.fromkeys(gid for _,_,gid in parsed))
    latest_by_gid={}
    if gids:
        marks=','.join(['%s']*len(gids))
        heads=frappe.db.sql(f"""SELECT usage_generation,MAX(CAST(sequence AS UNSIGNED))
            FROM `tabUsage Ledger Entry` WHERE usage_generation IN ({marks})
            GROUP BY usage_generation""",tuple(gids))
        if heads:
            pairs=','.join(['(%s,%s)']*len(heads))
            for entry in frappe.db.sql(
                f"""SELECT usage_generation,sequence,disposition,reason
                    FROM `tabUsage Ledger Entry` WHERE (usage_generation,sequence) IN ({pairs})""",
                tuple(value for gid,seq in heads for value in (gid,str(seq))),
                as_dict=True,
            ):
                latest_by_gid[entry.usage_generation]=entry
    retired=[]
    quarantines_by_project={}
    for row,identity,gid in parsed:
        latest=latest_by_gid.get(gid)
        if not latest or latest.sequence!=row['sequence'] or latest.disposition!='waived' or latest.reason not in ('gateway_restart','unprovable_close_tail'): continue
        project=identity[0]
        if project not in quarantines_by_project:
            rows=frappe.get_all('Usage Quarantine Receipt',filters=dict(project=project),fields=['payload'])
            quarantines_by_project[project]={
                tuple(q.get(k) for k in ('project','source_id','boot_id','execution_generation','leg_type'))
                for q in (json.loads(r.payload) for r in rows)
            }
        if tuple(identity) in quarantines_by_project[project]: continue
        retired.append(row)
    return dict(retired=retired)
