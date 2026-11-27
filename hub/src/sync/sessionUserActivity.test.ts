import { describe, expect, it } from 'bun:test'
import type { SyncEvent } from '@hapi/protocol'
import { toSessionSummary } from '@hapi/protocol'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { SyncEngine } from './syncEngine'

describe('user-activity ordering SSE', () => {
    it('advances meaningful activity for output and coalesces reasoning progress, excluding keepalives', () => {
        const store = new Store(':memory:'), events: SyncEvent[] = []
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast: (event: SyncEvent) => events.push(event) } as never)
        try {
            const session = engine.getOrCreateSession('activity-output', { path: '/tmp', host: 'test' }, null, 'default')
            const receive = (type: string, at: number) => {
                const message = store.messages.addMessage(session.id, { role: 'agent', content: { type: 'codex', data: { type, message: 'Progress' } } }, undefined, null, at)
                engine.handleRealtimeEvent({ type: 'message-received', sessionId: session.id, message })
            }
            receive('reasoning', 100)
            events.length = 0
            receive('reasoning', 200)
            receive('reasoning', 300)
            expect(engine.getSession(session.id)?.lastActivityAt).toBe(300)
            expect(events.filter(event => event.type === 'session-updated' && event.data && 'lastActivityAt' in event.data)).toHaveLength(0)
            const cache = (engine as unknown as { sessionCache: { flushActivityUpdates(now?: number): void } }).sessionCache
            cache.flushActivityUpdates()
            expect(events.filter(event => event.type === 'session-updated' && event.data && 'lastActivityAt' in event.data)).toHaveLength(0)
            cache.flushActivityUpdates(Date.now() + 1_000)
            expect(events.filter(event => event.type === 'session-updated' && event.data && 'lastActivityAt' in event.data)).toHaveLength(1)
            engine.handleSessionAlive({ sid: session.id, time: Date.now(), thinking: true })
            receive('usage', 900)
            expect(toSessionSummary(engine.getSession(session.id)!).lastActivityAt).toBe(300)
        } finally { engine.stop(); store.close() }
    })

    it('publishes a summary patch only when stored user input advances the clock', () => {
        const store = new Store(':memory:')
        const events: SyncEvent[] = []
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast: (event: SyncEvent) => events.push(event) } as never)
        try {
            const session = engine.getOrCreateSession('tag', { path: '/tmp', host: 'mac' }, null, 'default')
            const receive = (content: unknown, at: number, localId?: string) => {
                const message = store.messages.addMessage(session.id, content, localId, null, at)
                engine.handleRealtimeEvent({ type: 'message-received', sessionId: session.id, message })
            }
            const user = { role: 'user', content: { type: 'text', text: 'hello' } }
            receive(user, 100, 'prompt')
            expect(toSessionSummary(engine.getSession(session.id)!).lastUserMessageAt).toBe(100)
            expect(events.some(e => e.type === 'session-updated' && e.data && 'lastUserMessageAt' in e.data && e.data.lastUserMessageAt === 100)).toBe(true)
            events.length = 0
            receive(user, 500, 'prompt')
            receive({ role: 'agent', content: { type: 'text', text: 'working' } }, 900)
            engine.recordSessionActivity(session.id, 1_000)
            expect(toSessionSummary(engine.getSession(session.id)!).lastUserMessageAt).toBe(100)
            expect(events.filter(e => e.type === 'session-updated' && e.data && 'lastUserMessageAt' in e.data)).toHaveLength(0)
            receive(user, 2_000, 'next')
            expect(toSessionSummary(engine.getSession(session.id)!).lastUserMessageAt).toBe(2_000)
        } finally {
            engine.stop()
            store.close()
        }
    })
})
