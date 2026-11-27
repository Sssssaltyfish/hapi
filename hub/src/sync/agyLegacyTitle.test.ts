import { describe, expect, it } from 'bun:test'
import { Store } from '../store'
import { SessionCache } from './sessionCache'
import type { EventPublisher } from './eventPublisher'

describe('legacy AGY placeholder title repair', () => {
    function setup(extra: Record<string, unknown> = {}) {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('legacy-agy', {
            path: '/project', host: 'localhost', flavor: 'agy', futureField: { retained: true },
            summary: { text: 'Conversation deadbeef', updatedAt: 1 }, ...extra,
        }, null, 'default')
        if (extra.titleLocked === true) {
            store.sessions.updateSessionMetadata(session.id, session.metadata, session.metadataVersion, 'default', { titleLocked: true })
        }
        store.messages.addMessage(session.id, { role: 'user', meta: { isTranscriptEcho: true }, content: { type: 'text', text: 'Echo' } })
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'Fix original database issue' } })
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'Hello again' } })
        const cache = new SessionCache(store, { emit() {} } as unknown as EventPublisher)
        return { store, cache, session }
    }

    it('restores the original user prompt once without changing activity time', () => {
        const { store, cache, session } = setup()
        try {
            const before = store.sessions.getSession(session.id)!
            const restored = cache.refreshSession(session.id)!
            expect(restored.metadata?.promptTitle).toBe('Fix original database issue')
            expect(restored.metadata?.summary).toBeUndefined()
            expect((store.sessions.getSession(session.id)?.metadata as Record<string, unknown>).futureField).toEqual({ retained: true })
            expect(store.sessions.getSession(session.id)?.updatedAt).toBe(before.updatedAt)
            expect(cache.refreshSession(session.id)?.metadataVersion).toBe(restored.metadataVersion)
        } finally { store.close() }
    })

    it.each([{ name: 'Manual' }, { titleLocked: true }, { acpManualTitle: true }, { flavor: 'claude' }, { summary: { text: 'Meaningful native title', updatedAt: 1 } }])('preserves title ownership or meaningful titles: %j', (extra) => {
        const { store, cache, session } = setup(extra)
        try {
            const before = store.sessions.getSession(session.id)!
            cache.refreshSession(session.id)
            expect(store.sessions.getSession(session.id)?.metadata).toEqual(before.metadata)
        } finally { store.close() }
    })
})
