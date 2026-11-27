import { describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from './index'

const user = { role: 'user', content: { type: 'text', text: 'Input' } }
const agent = (type: string, extra: object) => ({ role: 'agent', content: { type: 'codex', data: { type, ...extra } } })

describe('persisted meaningful session activity', () => {
    it('tracks input, response, reasoning and tool changes while ignoring duplicate and metadata events', () => {
        const store = new Store(':memory:')
        try {
            const session = store.sessions.getOrCreateSession('activity', { path: '/tmp', host: 'test' }, null, 'default')
            const at = () => store.sessions.getSession(session.id)?.lastActivityAt
            store.messages.addMessage(session.id, user, 'input', null, 100)
            store.messages.addMessage(session.id, user, 'input', null, 999)
            expect(at()).toBe(100)
            store.messages.addMessage(session.id, agent('message', { message: 'Response' }), undefined, null, 200)
            store.messages.addMessage(session.id, agent('reasoning', { message: 'Thinking' }), undefined, null, 300)
            const tool = agent('tool-call', { callId: 'tool', name: 'Bash', input: { command: 'pwd' } })
            store.messages.upsertToolCallMessage(session.id, tool, 'tool', undefined, 400)
            store.messages.upsertToolCallMessage(session.id, agent('tool-call', { callId: 'tool', name: 'Bash', input: { command: 'pwd' }, status: 'in_progress' }), 'tool', undefined, 500)
            expect(at()).toBe(500)
            store.messages.upsertToolCallMessage(session.id, agent('tool-call', { callId: 'tool', name: 'Bash', input: { command: 'pwd' }, status: 'in_progress' }), 'tool', undefined, 600)
            store.messages.addMessage(session.id, agent('usage', { totalTokens: 100 }), undefined, null, 700)
            store.messages.addMessage(session.id, { role: 'agent', content: { type: 'output', data: { type: 'summary', summary: 'Display title' } } }, undefined, null, 800)
            store.messages.addMessage(session.id, { ...user, meta: { isTranscriptEcho: true } }, undefined, null, 900)
            store.sessions.touchSessionUpdatedAt(session.id, 1_000, 'default')
            expect(at()).toBe(500)
        } finally { store.close() }
    })

    it('backfills compressed old history once and survives reopening without adopting metadata time', () => {
        const directory = mkdtempSync(join(tmpdir(), 'hapi-session-activity-')), path = join(directory, 'db')
        try {
            let store = new Store(path)
            const session = store.sessions.getOrCreateSession('old', { path: '/tmp', host: 'test' }, null, 'default')
            store.messages.addMessage(session.id, user, 'input', null, 100)
            store.messages.addMessage(session.id, agent('reasoning', { message: 'Thinking '.repeat(1_000) }), undefined, null, 200)
            store.messages.addMessage(session.id, { role: 'agent', content: { type: 'event', data: { type: 'ready' } } }, undefined, null, 900)
            store.close()
            const db = new Database(path)
            db.exec('ALTER TABLE sessions DROP COLUMN last_activity_at; PRAGMA user_version = 36')
            db.close()
            store = new Store(path)
            expect(store.sessions.getSession(session.id)?.lastActivityAt).toBe(200)
            store.close()
            store = new Store(path)
            expect(store.sessions.getSession(session.id)?.lastActivityAt).toBe(200)
            store.close()
        } finally { rmSync(directory, { recursive: true, force: true }) }
    })
})
