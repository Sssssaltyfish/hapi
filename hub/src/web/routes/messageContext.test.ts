import { expect, test } from 'bun:test'
import { Hono } from 'hono'
import type { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { createMessagesRoutes } from './messages'

test('source resolution checks session access before reading persisted content', async () => {
    const calls: string[][] = []
    const engine = {
        resolveSessionAccess: (sessionId: string, namespace: string) => namespace === 'owner'
            ? { ok: true, sessionId, session: { active: false } }
            : { ok: false, reason: 'access-denied' },
        getSourceMessageContext: (sessionId: string, messageId: string) => {
            calls.push([sessionId, messageId])
            return messageId === 'missing' ? null : { message: { id: messageId } }
        },
    } as unknown as SyncEngine
    const app = (namespace: string) => {
        const result = new Hono<WebAppEnv>()
        result.use('*', async (c, next) => { c.set('namespace', namespace); await next() })
        result.route('/api', createMessagesRoutes(() => engine))
        return result
    }
    expect((await app('owner').request('/api/sessions/session/messages/source/source-context')).status).toBe(200)
    expect((await app('owner').request('/api/sessions/session/messages/missing/source-context')).status).toBe(404)
    expect((await app('other').request('/api/sessions/session/messages/source/source-context')).status).toBe(403)
    expect(calls).toEqual([['session', 'source'], ['session', 'missing']])
})

test('runner command previews are opt-in, session-scoped and recover only at the same revision', async () => {
    const stdout = 'start' + 'x'.repeat(5000) + 'end'
    const row = (exit_code: number) => ({
        id: 'result', contentRevision: 3, content: { role: 'agent', content: { type: 'codex', data: {
            type: 'tool-call-result', callId: 'call', output: { type: 'exec_command_end', stdout, output: stdout, exit_code }
        } } }
    })
    const messages = [row(0), row(1)]
    const engine = {
        resolveSessionAccess: (id: string) => id === 'owner'
            ? { ok: true, sessionId: id }
            : { ok: false, reason: 'access-denied' },
        getMessagesPage: () => ({ messages }),
        getVisibleMessage: (id: string, key: string) => id === 'owner' && key === 'result' ? messages[0] : null
    } as unknown as SyncEngine
    const app = createMessagesRoutes(() => engine)
    const path = '/sessions/owner/messages'
    const preview = await (await app.request(path + '?output=preview')).json() as { messages: typeof messages }
    const result = preview.messages[0]!.content.content.data.output
    expect(result.stdout).toMatch(/^start.*\n…\n.*end$/)
    expect(result.output).toBe(result.stdout)
    expect(result).toMatchObject({ historyOutput: { source: 'runner', messageId: 'result', revision: 3 } })
    expect(preview.messages[1]).toEqual(row(1))
    expect(await (await app.request(path)).json()).toEqual({ messages: [row(0), row(1)] })
    const detail = path + '/result/output?revision='
    expect(await (await app.request(detail + '3')).json()).toEqual({ stdout })
    expect((await app.request(detail + '2')).status).toBe(409)
    expect((await app.request(detail + 'bad')).status).toBe(400)
    expect((await app.request(detail.replace('owner', 'other') + '3')).status).toBe(403)
})

test('inline runner attachments and mixed media are references only in opted-in pages', async () => {
    const data = 'aW1hZ2U='
    const output = { content: [{ type: 'text', text: 'description' }, { type: 'image', mimeType: 'image/png', data }] }
    const messages = [
        { id: 'u', content: { role: 'user', content: { type: 'text', attachments: [
            { mimeType: 'image/png', path: '/temp/file', previewUrl: 'data:image/png;base64,' + data }
        ] } } },
        { id: 'r', content: { role: 'agent', content: { type: 'codex', data: { type: 'tool-call-result', callId: 'tool', output } } } },
    ]
    const engine = {
        resolveSessionAccess: () => ({ ok: true, sessionId: 's' }),
        getMessagesPage: () => ({ messages }),
        getVisibleMessage: () => messages[1],
    } as unknown as SyncEngine
    const app = createMessagesRoutes(() => engine)
    const path = '/sessions/s/messages'
    const preview = await (await app.request(path + '?media=reference')).text()
    expect(preview).not.toContain(data)
    expect(preview).toContain('hapi-inline://')
    expect(preview).toContain('description')
    expect(await (await app.request(path + '/r/output?revision=0')).json()).toEqual({ result: output })
    expect(await (await app.request(path)).json()).toEqual({ messages })
})
