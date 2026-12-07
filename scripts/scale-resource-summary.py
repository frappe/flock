#!/usr/bin/env python3
"""Rates from timestamped /proc samples; CPU percent is relative to one core."""
import json
import sys
import os
from itertools import pairwise
from pathlib import Path
from scale_records import read_records

def nic(text):
 for line in text.splitlines():
  if line.strip().startswith('eth0:'):
   p=line.split(':',1)[1].split();return [int(p[i]) for i in (0,8,3,11)]
 return None

def udp(text):
 lines=text.splitlines()
 for i, line in enumerate(lines[:-1]):
  if line.startswith('Udp:') and 'InDatagrams'in line:return dict(zip(line.split()[1:],map(int,lines[i+1].split()[1:]),strict=True))
 return {}

def report(samples):
 if not samples:return None
 totals={};intervals={};rss={};nicrates=[]
 for s in samples:
  for group,rows in s['groups'].items():rss[group]=max(rss.get(group,0),sum(r['rssKiB'] for r in rows))
 for a,b in pairwise(samples):
  dt=b['t']-a['t']
  if dt<=0:continue
  for group,rows in b['groups'].items():
   before={r['pid']:r for r in a['groups'].get(group,[])}
   ticks=sum(r['ticks']-before[r['pid']]['ticks'] for r in rows if r['pid'] in before)
   rate=ticks/b['hz']/dt*100
   totals[group]=totals.get(group,0)+ticks/b['hz'];intervals.setdefault(group,[]).append(rate)
  na,nb=nic(a['net']['dev']),nic(b['net']['dev'])
  if na and nb:nicrates.append([(nb[i]-na[i])/dt*8/1e6 for i in (0,1)])
 duration=samples[-1]['t']-samples[0]['t'];first,last=udp(samples[0]['net']['snmp']),udp(samples[-1]['net']['snmp'])
 owned=[]
 for s in samples:
  for row in s['net']['udp'].splitlines()[1:]:
   cols=row.split()
   if len(cols)>12 and cols[1].endswith(':C3BD'):
    owned.append((int(cols[-1]),int(cols[4].split(':')[0],16)))
 return dict(ownedUdp50109DropsDelta=max(v[0] for v in owned)-min(v[0] for v in owned) if owned else None,ownedUdp50109KernelTxQueuePeakBytes=max(v[1] for v in owned) if owned else None,maxPressure={k:max(s['pressure'][k] for s in samples) for k in ('cpu','memory')},samples=len(samples),seconds=duration,peakRssKiB=rss,cpuMeanPctOneCore={k:v/duration*100 for k,v in totals.items()} if duration else {},cpuPeakPctOneCore={k:max(v) for k,v in intervals.items()},eth0PeakMbps={name:max(v[i] for v in nicrates) for i,name in enumerate(('rx','tx'))} if nicrates else None,eth0MeanMbps={name:(nic(samples[-1]['net']['dev'])[i]-nic(samples[0]['net']['dev'])[i])*8/1e6/duration for i,name in enumerate(('rx','tx'))} if duration and nic(samples[-1]['net']['dev']) else None,udpHostDelta={k:last.get(k,0)-v for k,v in first.items()})

for name in sys.argv[1:]:
 local=[];remote=[];skipped=0
 records,recovery,_=read_records(Path(name).read_text())
 for r in records:
  if 'probeSupervisorPid' in r:
   groups={k:[] for k in ('gateway','worker','control','database')}
   for p in r['ownedProcesses']:
    if p['comm'].startswith('mediasoup'):groups['worker'].append(dict(pid=p['pid'],ticks=p['cpuTicks'],rssKiB=p['rssKiB']))
    elif p['comm']=='MainThread' and 'native-host.ts' in p.get('args','') and '.bin/tsx' not in p['args']:groups['gateway'].append(dict(pid=p['pid'],ticks=p['cpuTicks'],rssKiB=p['rssKiB']))
   roots={p['pid'] for p in r['ownedProcesses'] if p.get('args','').startswith('node tests/load/native-publisher.mjs')}
   owned=set(roots)
   while True:
    children={p['pid'] for p in r['ownedProcesses'] if p['parent'] in owned}
    if children<=owned:break
    owned|=children
   if owned:groups['publisher']=[dict(pid=p['pid'],ticks=p['cpuTicks'],rssKiB=p['rssKiB']) for p in r['ownedProcesses'] if p['pid'] in owned]
   for key,field in (('control','controlProcesses'),('database','databaseProcesses')):
    groups[key]=[dict(pid=p['pid'],ticks=p['cpuTicks'],rssKiB=p['rssKiB']) for p in r[field]]
   local.append(dict(t=r['elapsedSeconds'],hz=os.sysconf('SC_CLK_TCK'),groups=groups,net=r['network'],pressure=r['pressure']))
  elif r.get('remoteSample'):
   if 'VmRSS:' not in r['status']:
    skipped+=1;continue
   stat=r['stat'].split(') ',1)[1].split();pid=int(r['stat'].split()[0]);rss=int(r['status'].split('VmRSS:')[1].split()[0])
   remote.append(dict(t=r['monotonic'],hz=r['clockTicks'],groups={'receiver':[dict(pid=pid,ticks=int(stat[11])+int(stat[12]),rssKiB=rss)],**({'publisher':r['publisherProcesses']} if r.get('publisherProcesses') else {})},net=r['network'],pressure={k:float(r['pressure'][k].split('avg10=')[1].split()[0]) for k in ('cpu','memory')}))
 print(json.dumps(dict(artifact=name,logRecovery={k:v for k,v in recovery.items() if k!='goObjectSpans'},remoteSamplesWithoutRss=skipped,launcherClockTicks=os.sysconf('SC_CLK_TCK'),local=report(local),remote=report(remote)),sort_keys=True))
