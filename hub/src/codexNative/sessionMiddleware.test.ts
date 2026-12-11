import { expect, test } from 'bun:test'
import { Hono } from 'hono'
import { FOLLOW_SESSION_REDIRECTS_HEADER } from '@hapi/protocol'
import type { SyncEngine } from '../sync/syncEngine'
import type { WebAppEnv } from '../web/middleware/auth'
import type { NativeRegistry } from './registry'
import { nativeSessionMiddleware } from './sessionMiddleware'

test('an unbound Desktop record exposes its stored history and rejects managed controls after alias resolution', async () => {
    const registry = { refresh: async () => {}, alias: () => undefined } as unknown as NativeRegistry
    const engine = {
        resolveSessionAccess: (_id: string, _namespace: string, options: { followRedirects?: boolean }) => ({
            ok: true,
            session: { metadata: options.followRedirects
                ? { flavor: 'codex', codexRuntime: { kind: 'attached', bindingId: 'archived-desktop' } }
                : { flavor: 'codex' } },
        }),
    } as unknown as SyncEngine
    const app = new Hono<WebAppEnv>()
    app.use('*', (c, next) => { c.set('namespace', 'owner'); return next() })
    app.use('/api/sessions/*', nativeSessionMiddleware(registry, () => engine))
    app.all('*', c => c.text('managed handler'))
    const headers = { [FOLLOW_SESSION_REDIRECTS_HEADER]: '1' }
    for (const path of ['messages', 'messages/message-id/source-context', 'export', 'outline']) {
        expect((await app.request('/api/sessions/alias/' + path, { headers })).status).toBe(200)
    }
    for (const [path, method] of [['messages', 'POST'], ['resume', 'POST'], ['file', 'GET'], ['pin', 'PUT']]) {
        expect((await app.request('/api/sessions/alias/' + path, { method, headers })).status).toBe(409)
    }
    expect((await app.request('/api/sessions/runner/messages', { method: 'POST' })).status).toBe(200)
})
