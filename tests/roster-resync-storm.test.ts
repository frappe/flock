import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {WebSocketServer, WebSocket} from 'ws';
import {Call} from '@finch/core';

// A client joining mid-storm faces a cursor gap behind the recent window.
// It must track the count promptly with a bounded number of snapshot page
// walks — not pump pages for as long as summaries flow — and converge fully
// once the storm subsides.
test('roster resync stays bounded during a summary storm', async () => {
  let snapshots = 0, deltas = 0;
  let cursor = 0;
  const members: any[] = [{connection: 'self', subject: 'self'}];
  const joinAt = 150;
  const stormReady = Promise.withResolvers<void>();
  const stormDone = Promise.withResolvers<void>();
  const wss = new WebSocketServer({port: 0});
  await once(wss, 'listening');
  const serverPort = (wss.address() as {port: number}).port;
  const recent: any[] = [];
  wss.on('connection', (ws: WebSocket) => {
    ws.on('message', (raw: Buffer) => {
      const m = JSON.parse(String(raw));
      const reply = (result: any) => setTimeout(() => ws.send(JSON.stringify({id: m.id, result})), 20);
      if (m.method === 'join') {
        reply({participants: [{connection: 'self', subject: 'self', local: true}], rosterProtocol: 1, receiverDemandProtocol: 1, receiverDemandRevision: 1, maxVisibleCameras: 16, memberCount: members.length, actions: [], producers: [], expires_at: Math.floor(Date.now() / 1000) + 300, connection: 'self', protocol: 1});
        return;
      }
      if (m.method === 'rosterSnapshot') {
        snapshots++;
        // Paged like the gateway: 64 members per walk step.
        const offset = m.data?.next ? Number(m.data.next) : 0;
        const items = members.slice(offset, offset + 64);
        const next = offset + 64 < members.length ? String(offset + 64) : null;
        reply({items, cursor, next});
        return;
      }
      if (m.method === 'rosterDeltas') {
        deltas++;
        reply({items: [], cursor: m.data.cursor, more: false});
        return;
      }
      reply({});
    });
    // The storm never pauses for the whole test.
    (async () => {
      for (let i = 0; i < 1200; i++) {
        if (ws.readyState !== WebSocket.OPEN) { stormDone.resolve(); return; }
        cursor++;
        const member = {connection: 'c' + i, subject: 'm-' + i};
        members.push(member);
        recent.push({cursor, participant: member});
        if (recent.length > 32) recent.shift();
        ws.send(JSON.stringify({event: 'rosterSummary', data: {cursor, count: members.length, recent: [...recent]}}));
        if (members.length === joinAt) stormReady.resolve();
        await new Promise((r) => setTimeout(r, 1));
      }
      stormDone.resolve();
    })();
  });
  const call = new Call({rosterQuiescenceMs: 100}) as any;
  let last: any[] = [];
  call.onParticipants = (p: any[]) => { last = p; };
  try {
    await call.connect(`ws://127.0.0.1:${serverPort}/signal`);
    await stormReady.promise;
    await call.join({token: 't', project: 'p', room: 'r'});
    const countSoon = call.rosterCount;
    const snapshotsAtJoin = snapshots;
    // The storm ends quickly; the bounded catch-up walk starts only after the
    // configured 100 ms quiet window, then walks the paged snapshot once.
    await stormDone.promise;
    await new Promise((r) => setTimeout(r, 900));
    console.log('RESYNC_STORM', JSON.stringify({snapshots, deltas, lastSize: last.length, rosterCount: call.rosterCount, countSoon}));
    assert.ok(countSoon >= joinAt, `count tracks the storm tip promptly, got ${countSoon}`);
    assert.equal(snapshotsAtJoin, 0, `no page walk inside the join, got ${snapshotsAtJoin}`);
    assert.ok(snapshots <= 30, `about one catch-up walk, got ${snapshots}`);
    assert.ok(snapshots >= 1, `the catch-up walk runs, got ${snapshots}`);
    assert.ok(last.length >= 1100, `members converge through recents, got ${last.length}`);
  } finally {
    await call.leave().catch(() => {});
    wss.close();
  }
});
