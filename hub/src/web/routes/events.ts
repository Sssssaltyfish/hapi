import { Hono } from 'hono'
import { FOLLOW_SESSION_REDIRECTS_HEADER } from '@hapi/protocol'
import { streamSSE } from 'hono/streaming'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { SSEManager, SSEResumeResult } from '../../sse/sseManager'
import type { SyncEngine } from '../../sync/syncEngine'
import type { VisibilityState } from '../../visibility/visibilityTracker'
import type { VisibilityTracker } from '../../visibility/visibilityTracker'
import type { WebAppEnv } from '../middleware/auth'
import { compressSseResponse } from '../sseCompression'
import { requireSession } from './guards'
import { type NativeRegistry, nativeSessionId, parseNativeSessionId } from '../../codexNative/registry'
import { subscribeCompanionEvents } from '../../codexNative/companionEvents'

function parseOptionalId(value: string | undefined): string | null {
    if (!value) {
        return null
    }
    return value.trim() ? value : null
}

function parseBoolean(value: string | undefined): boolean {
    if (!value) {
        return false
    }
    return value === 'true' || value === '1'
}

function parseVisibility(value: string | undefined): VisibilityState {
    return value === 'visible' ? 'visible' : 'hidden'
}

const visibilitySchema = z.object({
    subscriptionId: z.string().min(1),
    visibility: z.enum(['visible', 'hidden'])
})

export function createEventsRoutes(
    getSseManager: () => SSEManager | null,
    getSyncEngine: () => SyncEngine | null,
    getVisibilityTracker: () => VisibilityTracker | null,
    nativeRegistry?: NativeRegistry,
): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()

    app.get('/events', async (c) => {
        const manager = getSseManager()
        if (!manager) {
            return c.json({ error: 'Not connected' }, 503)
        }

        const query = c.req.query()
        const all = parseBoolean(query.all)
        const sessionId = parseOptionalId(query.sessionId)
        const machineId = parseOptionalId(query.machineId)
        const subscriptionId = randomUUID()
        const visibility = parseVisibility(query.visibility)
        // Native EventSource auto-reconnects keep the original URL and carry
        // the freshest cursor in the standard Last-Event-ID header; the query
        // parameter covers manually created reconnects (new EventSource with
        // a rebuilt URL). Header wins - it is never staler than the URL.
        const resumeFrom = parseOptionalId(c.req.header('Last-Event-ID'))
            ?? parseOptionalId(query.lastEventId)
        const namespace = c.get('namespace')
        let resolvedSessionId = sessionId
        let native: { endpoint: NativeRegistry['endpoints'][number]; threadId: string } | undefined

        if (sessionId || machineId) {
            const engine = getSyncEngine()
            if (!engine) {
                return c.json({ error: 'Not connected' }, 503)
            }
            if (sessionId) {
                if (nativeRegistry) {
                    await nativeRegistry.refresh()
                    const parsed = parseNativeSessionId(sessionId)
                    if (parsed) {
                        const endpoint = nativeRegistry.get(namespace, parsed.endpointId)
                        if (!endpoint) return c.json({ error: 'Native session not found' }, 404)
                        native = { endpoint, threadId: parsed.threadId }
                    } else {
                        const followRedirects = c.req.header(FOLLOW_SESSION_REDIRECTS_HEADER) === '1'
                        const access = engine.resolveSessionAccess(sessionId, namespace, { followRedirects })
                        if (access.ok) native = nativeRegistry.alias(access.session, namespace)
                    }
                }
                if (native && nativeRegistry) {
                    if (await nativeRegistry.isDesktopDetached(namespace, native.endpoint.config.id, native.threadId))
                        return c.json({ error: 'Desktop thread is detached' }, 409)
                    resolvedSessionId = nativeSessionId(native.endpoint.config.id, native.threadId)
                } else {
                    const sessionResult = requireSession(c, engine, sessionId)
                    if (sessionResult instanceof Response) return sessionResult
                    resolvedSessionId = sessionResult.sessionId
                }
            }
            if (machineId) {
                const machine = engine.getMachine(machineId)
                if (!machine) {
                    return c.json({ error: 'Machine not found' }, 404)
                }
                if (machine.namespace !== namespace) {
                    return c.json({ error: 'Machine access denied' }, 403)
                }
            }
        }

        const response = streamSSE(c, async (stream) => {
            let release: (() => void) | undefined
            // Drain existing backlog in bounded writes without delaying new
            // events. Each frame retains its own id, even within a gzip flush.
            const writeBatch = async (items: SSEResumeResult['replay']) => {
                let chunk = ''
                for (const item of items) {
                    if (stream.aborted || c.req.raw.signal.aborted) return
                    // JSON.stringify produces one line. IDs are generated by the manager.
                    chunk += `data: ${item.serialized}\nid: ${item.eventId}\n\n`
                    if (chunk.length >= 16 * 1024) {
                        await stream.write(chunk)
                        chunk = ''
                    }
                }
                if (chunk) await stream.write(chunk)
            }
            // Reconnects supply the last SSE id they saw; when the manager
            // still has everything after it, the missed events are replayed
            // here and the client skips its REST resync (`resume: 'ok'`).
            const { resume, replay } = manager.subscribe({
                id: subscriptionId,
                namespace,
                all,
                stateOnly: parseBoolean(query.stateOnly),
                sessionId: resolvedSessionId,
                machineId,
                visibility,
                resumeFrom: native ? null : resumeFrom,
                bufferUntilReady: true,
                sendBatch: writeBatch,
                send: (event, eventId, serializedEvent) => stream.writeSSE({ data: serializedEvent ?? JSON.stringify(event), id: eventId }),
                close: () => stream.abort(),
                sendHeartbeat: async () => {
                    await stream.writeSSE({
                        data: JSON.stringify({
                            type: 'heartbeat',
                            namespace,
                            data: {
                                timestamp: Date.now()
                            }
                        })
                    })
                }
            })

            try {
                // Verdict first, replay second, live traffic third: the client
                // decides whether to resync from the verdict, so it must never
                // see replayed or live events before it.
                await stream.writeSSE({
                    data: JSON.stringify({
                        type: 'connection-changed',
                        data: {
                            status: 'connected',
                            subscriptionId,
                            resume: native ? 'gap' : resume
                        }
                    })
                })

                await writeBatch(replay)
                await manager.drainPending(subscriptionId)
                if (native && sessionId && !stream.aborted && !c.req.raw.signal.aborted) {
                    release = await subscribeCompanionEvents(native.endpoint.service, native.threadId, sessionId,
                        event => stream.writeSSE({ data: JSON.stringify(event) }), () => stream.abort())
                }

                await new Promise<void>((resolve) => {
                    const done = () => resolve()
                    if (stream.aborted || c.req.raw.signal.aborted) { done(); return }
                    c.req.raw.signal.addEventListener('abort', done, { once: true })
                    stream.onAbort(done)
                })
            } finally {
                release?.()
                manager.unsubscribe(subscriptionId)
            }
        })

        return compressSseResponse(response, c.req.header('Accept-Encoding'))
    })

    app.post('/visibility', async (c) => {
        const tracker = getVisibilityTracker()
        if (!tracker) {
            return c.json({ error: 'Not connected' }, 503)
        }

        const json = await c.req.json().catch(() => null)
        const parsed = visibilitySchema.safeParse(json)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body' }, 400)
        }

        const namespace = c.get('namespace')
        const updated = tracker.setVisibility(parsed.data.subscriptionId, namespace, parsed.data.visibility)
        if (!updated) {
            return c.json({ error: 'Subscription not found' }, 404)
        }

        return c.json({ ok: true })
    })

    return app
}
