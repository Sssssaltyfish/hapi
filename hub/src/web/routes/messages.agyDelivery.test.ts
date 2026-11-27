import { expect, it } from 'bun:test'
import { Hono } from 'hono'
import { Store } from '../../store'
import { SyncEngine } from '../../sync/syncEngine'
import { RpcRegistry } from '../../socket/rpcRegistry'
import type { WebAppEnv } from '../middleware/auth'
import { createMessagesRoutes } from './messages'

it('preserves an explicit HTTP AGY ACP steer through live CLI delivery and queues its later replay', async () => {
    const store = new Store(':memory:')
    const packets: unknown[] = []
    const io = { of: (namespace: string) => ({
        to: () => ({ emit: (_event: string, packet: unknown) => { if (namespace === '/cli') packets.push(packet) } }),
        adapter: { rooms: { get: () => undefined } }
    }) }
    const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
    try {
        const session = engine.getOrCreateSession('http-agy-steer', {
            path: '/tmp', host: 'test', flavor: 'agy', agyProtocol: 'acp'
        }, null, 'default')
        engine.handleSessionAlive({ sid: session.id, time: Date.now(), thinking: true })
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => { c.set('namespace', 'default'); await next() })
        app.route('/', createMessagesRoutes(() => engine))
        const response = await app.request(`/sessions/${session.id}/messages`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: 'Pivot now', localId: 'live-steer', deliveryMode: 'steer' })
        })
        expect(response.status).toBe(200)
        expect(packets).toContainEqual(expect.objectContaining({
            body: expect.objectContaining({ message: expect.objectContaining({
                content: expect.objectContaining({ meta: expect.objectContaining({ deliveryMode: 'steer' }) })
            }) })
        }))
        expect(engine.getDeliverableMessagesAfter(session.id, { afterSeq: 0, limit: 10, now: Date.now() })[0]?.content)
            .toMatchObject({ meta: { deliveryMode: 'queue' } })
    } finally { engine.stop(); store.close() }
})
