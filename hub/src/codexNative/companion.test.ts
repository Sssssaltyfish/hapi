import { expect, test } from 'bun:test'
import { Hono } from 'hono'
import type { MessagesResponse, SessionResponse, SessionsResponse } from '@hapi/protocol/apiTypes'
import { SSEManager } from '../sse/sseManager'
import type { SyncEngine } from '../sync/syncEngine'
import { VisibilityTracker } from '../visibility/visibilityTracker'
import type { WebAppEnv } from '../web/middleware/auth'
import { createEventsRoutes } from '../web/routes/events'
import { createSessionsRoutes } from '../web/routes/sessions'
import { nativeSessionId, NativeRegistry } from './registry'
import { NativeService } from './service'
import { companionHistory } from './companionHistory'
import { nativeSessionMiddleware } from './sessionMiddleware'
import { record, type NativeConnection, type NativeEvent, type NativeRecord, type NativeRequest } from './transport'

const config = { namespace: 'team', id: 'desktop', label: 'Mac', endpoint: 'unix:///mock.sock' }
const thread = { id: 'chat', cwd: '/work', name: 'Shared task', status: { type: 'active' } }
const sessionId = nativeSessionId(config.id, thread.id)
const base = '/api/sessions/' + encodeURIComponent(sessionId)

async function fixture(options: { consumeBeforeDelete?: boolean } = {}) {
    const queue = new Map<string, NativeRecord>()
    const calls: { method: string; params: NativeRecord }[] = []
    const replies: unknown[] = []
    const sockets: Set<(event: NativeEvent) => void>[] = []
    const requests = new Map<string, NativeRequest>()
    const service = new NativeService(config, () => {
        const listeners = new Set<(event: NativeEvent) => void>()
        sockets.push(listeners)
        return {
            listeners, requests, connect: async () => {}, close: () => listeners.clear(),
            reply: async (id: string, threadId: string, response: unknown) => {
                replies.push({ id, threadId, response }); return { resolved: true, alreadyResolved: false }
            },
            request: async (method: string, params: NativeRecord) => {
                calls.push({ method, params })
                if (method === 'thread/read' || method === 'thread/resume') return { thread }
                if (method === 'thread/turns/list') return { data: [{ id: 'running', status: 'inProgress' }] }
                if (method === 'thread/items/list') {
                    if (params.cursor && params.cursor !== 'older-page') throw new Error('Invalid cursor')
                    const item = params.cursor ? { id: 'u', clientId: 'first', type: 'userMessage', content: [{ type: 'text', text: 'Question' }] }
                        : { id: 'a', type: 'agentMessage', text: 'Reply' }
                    return { data: [{ item, startedAtMs: 100, turnId: 'turn' }], nextCursor: params.cursor ? null : 'older-page' }
                }
                if (method === 'thread/queue/list') return { data: [...queue.values()] }
                if (method === 'thread/queue/add') {
                    const id = 'queue/' + params.clientUserMessageId
                    const entry = { id, input: params.input, clientUserMessageId: params.clientUserMessageId }
                    queue.set(id, entry); return { queuedSubmission: entry }
                }
                if (method === 'thread/queue/delete') {
                    if (options.consumeBeforeDelete) queue.clear()
                    return { deleted: queue.delete(String(params.queuedSubmissionId)) }
                }
                if (method === 'turn/steer' || method === 'turn/interrupt') return {}
                throw new Error('Unexpected daemon operation: ' + method)
            },
        } as unknown as NativeConnection
    })
    const registry = new NativeRegistry([config], () => service)
    await registry.trackCreated(config.namespace, config.id, thread)
    const tracker = new VisibilityTracker(), manager = new SSEManager(0, tracker)
    const engine = {
        resolveSessionAccess: () => ({ ok: false, reason: 'not-found' }),
        getSessionsByNamespace: () => [], getFutureScheduledMessageCounts: () => new Map(),
        getNextScheduledAtBySessionIds: () => new Map(), getPrimaryAttachedJobsBySessionIds: () => new Map(),
    } as unknown as SyncEngine
    const app = new Hono<WebAppEnv>()
    app.use('*', (c, next) => { c.set('namespace', c.req.header('namespace') ?? config.namespace); return next() })
    app.use('/api/sessions/*', nativeSessionMiddleware(registry, () => engine))
    app.route('/api', createSessionsRoutes(() => engine, { nativeRegistry: registry }))
    app.route('/api', createEventsRoutes(() => manager, () => engine, () => tracker, registry))
    const post = (path: string, body: unknown) => app.request(base + path, { method: 'POST', body: JSON.stringify(body) })
    return { app, post, service, queue, calls, replies, sockets, requests }
}

test('ordinary phone routes list the same daemon identity, page its history and use its queue and active turn', async () => {
    const { app, post, service, queue, calls } = await fixture()
    try {
        const catalog = await (await app.request('/api/sessions')).json() as SessionsResponse
        expect(catalog.sessions.map(row => row.id)).toEqual([sessionId])
        const detail = await (await app.request(base)).json() as SessionResponse
        expect(detail.session.metadata?.nativeCodex?.threadId).toBe('chat')
        const latest = await (await app.request(base + '/messages?limit=1')).json() as MessagesResponse
        expect(latest.messages[0]?.content).toMatchObject({ role: 'agent', content: { data: { message: 'Reply' } } })
        const older = await (await app.request(base + '/messages?limit=1&beforeAt=100&beforeSeq=' + latest.page.nextBeforeSeq)).json() as MessagesResponse
        expect(older.messages[0]).toMatchObject({ localId: 'first', content: { role: 'user' } })
        expect(older.messages[0]!.seq!).toBeLessThan(latest.messages[0]!.seq!)
        expect(calls.filter(call => call.method === 'thread/items/list').map(call => call.params.cursor)).toEqual([undefined, 'older-page'])
        const after = await (await app.request(base + '/messages?afterAt=100&afterSeq=' + latest.page.snapshotHeadSeq +
            '&epoch=' + latest.page.epoch)).json() as MessagesResponse
        expect(after.page).toMatchObject({ direction: 'after', reset: false, hasMore: false })
        expect(after.messages).toEqual([])
        expect((await post('/messages', { text: 'Additional details', localId: 'phone' })).status).toBe(200)
        const rows = await (await app.request(base + '/messages')).json() as MessagesResponse
        const queued = rows.messages.find(row => row.localId === 'phone')!
        expect(queued.invokedAt).toBeNull()
        expect(await (await post('/messages/queued-state', { localIds: ['phone'] })).json()).toMatchObject({ queuedLocalIds: ['phone'] })
        expect(await (await post('/messages/' + encodeURIComponent(queued.id) + '/steer', {})).json()).toMatchObject({ status: 'steered', localId: 'phone' })
        expect(queue.size).toBe(0)
        expect(calls.find(call => call.method === 'turn/steer')?.params).toMatchObject({ expectedTurnId: 'running', clientUserMessageId: 'phone' })
        expect((await post('/abort', {})).status).toBe(200)
        expect(calls.at(-1)).toEqual({ method: 'turn/interrupt', params: { threadId: 'chat', turnId: 'running' } })
        expect((await app.request(base + '/messages', { headers: { namespace: 'other' } })).status).toBe(404)
    } finally { service.dispose() }
})

test('a one-row phone page can split a completed tool result and then read its call exactly once', async () => {
    const { service } = await fixture()
    const tool = { turnId: 't', startedAtMs: 10, completedAtMs: 20,
        item: { type: 'commandExecution', id: 'operation', command: 'pwd', status: 'completed', aggregatedOutput: '/work' } }
    service.items = async () => ({ data: [tool], nextCursor: null })
    service.item = async (_thread, turnId, itemId) => turnId === 't' && itemId === 'operation' ? tool : null
    try {
        const first = await companionHistory(service, thread.id, { limit: 1 })
        expect(first.messages.map(message => message.id)).toEqual(['native:operation:result'])
        expect(first.page.hasMore).toBe(true)
        const before = await companionHistory(service, thread.id, { limit: 1, beforeAt: first.page.nextBeforeAt!, beforeSeq: first.page.nextBeforeSeq! })
        expect(before.messages.map(message => message.id)).toEqual(['native:operation:call'])
        expect(before.page.hasMore).toBe(false)
    } finally { service.dispose() }
})

test('a concurrently consumed submission is never reported as cancelled', async () => {
    const { app, post, service } = await fixture({ consumeBeforeDelete: true })
    try {
        await post('/messages', { text: 'Hello', localId: 'race' })
        expect((await app.request(base + '/messages/' + encodeURIComponent('native-queue:queue/race'),
            { method: 'DELETE' })).status).toBe(409)
    } finally { service.dispose() }
})

test('scoped phone SSE attaches without history, projects requests, and answers only the specified request', async () => {
    const { app, post, service, sockets, requests, replies, calls } = await fixture()
    const response = await app.request('/api/events?sessionId=' + encodeURIComponent(sessionId))
    const reader = response.body!.getReader()
    const frame = async () => new TextDecoder().decode((await reader.read()).value)
    try {
        expect(await frame()).toContain('"resume":"gap"')
        expect(await frame()).toContain('"type":"messages-invalidated"')
        expect(await frame()).toContain('"type":"session-updated"')
        expect(calls.find(call => call.method === 'thread/resume')?.params).toEqual({ threadId: 'chat', excludeTurns: true })
        requests.set('42', { method: 'item/tool/requestUserInput', id: 42, params: { threadId: 'chat', questions: [{ id: 'x', question: 'Which?' }] } })
        for (const listeners of sockets) for (const listener of listeners)
            listener({ method: 'hapi/request', params: requests.get('42') })
        expect(await frame()).toContain('"type":"session-updated"')
        const detail = await (await app.request(base)).json() as SessionResponse
        expect(detail.session.agentState?.requests?.['42']?.tool).toBe('request_user_input')
        expect((await post('/permissions/42/approve', { answers: { x: ['First'] } })).status).toBe(200)
        expect(replies).toEqual([{ id: '42', threadId: 'chat', response: { result: { answers: { x: { answers: ['First'] } } } } }])
        expect((await post('/permissions/missing/approve', {})).status).toBe(404)
        requests.set('command', { id: 'command', method: 'item/commandExecution/requestApproval', params: { threadId: 'chat' } })
        expect((await post('/permissions/command/deny', { decision: 'approved' })).status).toBe(400)
        expect((await post('/permissions/command/deny', {})).status).toBe(200)
        expect(record(replies.at(-1)).response).toEqual({ result: { decision: 'decline' } })
    } finally {
        const parked = reader.read().catch(() => null)
        await Bun.sleep(0)
        await reader.cancel()
        await parked
        service.dispose()
    }
})
