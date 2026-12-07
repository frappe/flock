import { nodeControl } from '../node-control.js'
import { start } from '../../../packages/server/src/index.js'
import { createServer } from 'node:http'
import { WebSocket } from 'ws'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createActivation } from '../../../.dev/suite-adapter/verified/frontend/src/apps/meet/internal/activation.ts'
const fixture = await nodeControl(import.meta.url)
globalThis.WebSocket = WebSocket as any

test('public SDK joins backend-issued identity through a prefixed signaling endpoint', async () => {
  const app = await start({ port: 0, rtcPort: 50571, workerCount: 1 })
  const gateway = `http://127.0.0.1:${(app.server.address() as any).port}`
  const proxy = createServer()
  proxy.on('upgrade', (req, socket, head) => {
    assert.equal(req.url, '/pilot/signal')
    req.url = '/signal'
    app.server.emit('upgrade', req, socket, head)
  })
  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve))
  const room = 'adapter-' + crypto.randomUUID()
  const call = async (path: string, body: any) => {
    const res = await fetch(gateway + path, { method: 'POST', headers: { authorization: 'Bearer ' + fixture.alpha.secret }, body: JSON.stringify(body) })
    assert.equal(res.status, 200, path)
    return res.json()
  }
  type ActivationHandle = { join(): Promise<void>; leave(): Promise<void>; session: { getSnapshot(): { state: string; localTracks: { mic: unknown } } } }
  let active: ActivationHandle | undefined
  try {
    const selected = await call('/v1/sessions/ensure', { room, operation_id: crypto.randomUUID() })
    const admission = async () => ({
      route: { version: 'v1', backend: 'owned', signaling_url: `ws://127.0.0.1:${(proxy.address() as any).port}/pilot/signal`, project: fixture.alpha.id, room, session: selected.session, incarnation: selected.incarnation, protocol: 1, policy: 'plaintext-restricted-v1', release: 'flock-dc37960-protocol1' },
      grant: await call('/v1/grants', { room, session: selected.session, incarnation: selected.incarnation, subject: 'adapter', endpoint: crypto.randomUUID(), actions: [], ttl: 60, operation_id: crypto.randomUUID() }),
    })
    active = createActivation('pilot', { join: admission, fresh: admission, leave: async () => {} })
    await active.join()
    assert.equal(active.session.getSnapshot().state, 'joined')
    assert.equal(active.session.getSnapshot().localTracks.mic, undefined)
  } finally {
    await active?.leave()
    await new Promise<void>(resolve => proxy.close(() => resolve()))
    await app.close()
  }
})
