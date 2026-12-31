import { Hono } from 'hono'
import { z } from 'zod'
import type { DecryptedMessage } from '@hapi/protocol/types'
import { AGENT_MESSAGE_PAYLOAD_TYPE, isObject, MessagesQuerySchema, QueuedStateRequestSchema, SendMessageRequestSchema } from '@hapi/protocol'
import type { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { requireSessionFromParam, requireSyncEngine } from './guards'
import { runnerMediaReferences, runnerMediaResult } from './historyMedia'
import { historyPreview } from './historyOutput'
import { withToolFallback } from '../permissionWindow'

// Only project the structured command completion produced by the Codex runner.
// Its result row can be on a different page from the call. Leave unrecognized
// envelopes, failures and distinct output channels intact.
function runnerCommand(message: DecryptedMessage) {
    const record = message.content
    if (!isObject(record) || record.role !== 'agent') return
    const payload = record.content
    if (!isObject(payload) || payload.type !== AGENT_MESSAGE_PAYLOAD_TYPE) return
    const data = payload.data
    if (!isObject(data) || data.type !== 'tool-call-result' || typeof data.callId !== 'string' || data.is_error) return
    const output = data.output
    if (!isObject(output) || output.type !== 'exec_command_end' || output.error || output.success === false
        || (output.status != null && output.status !== 'completed')
        || (output.exit_code != null && output.exit_code !== 0) || (output.exitCode != null && output.exitCode !== 0)
        || (output.status !== 'completed' && output.exit_code !== 0 && output.exitCode !== 0)
        || typeof output.stdout !== 'string' || (output.output != null && output.output !== output.stdout)) return
    return { record, payload, data, output, stdout: output.stdout }
}

function previewCommand(message: DecryptedMessage): DecryptedMessage {
    const command = runnerCommand(message)
    if (!command) return message
    const { record, payload, data, output, stdout } = command
    const preview = historyPreview(stdout)
    if (preview === stdout) return message
    const result = {
        ...output, stdout: preview, ...(output.output === stdout ? { output: preview } : {}),
        historyOutput: { source: 'runner', messageId: message.id, revision: message.contentRevision ?? 0 }
    }
    return { ...message, content: { ...record, content: { ...payload, data: { ...data, output: result } } } }
}

export function createMessagesRoutes(getSyncEngine: () => SyncEngine | null): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()

    app.get('/sessions/:id/messages', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }
        const sessionId = sessionResult.sessionId

        const parsed = MessagesQuerySchema.safeParse(c.req.query())
        if (!parsed.success) {
            return c.json({ error: 'Invalid query', issues: parsed.error.flatten() }, 400)
        }

        const limit = parsed.data.limit ?? 50
        const before = parsed.data.beforeAt !== undefined && parsed.data.beforeSeq !== undefined
            ? { at: parsed.data.beforeAt, seq: parsed.data.beforeSeq }
            : null
        const after = parsed.data.afterAt !== undefined && parsed.data.afterSeq !== undefined
            ? { at: parsed.data.afterAt, seq: parsed.data.afterSeq }
            : null
        const until = parsed.data.untilAt !== undefined && parsed.data.untilSeq !== undefined
            ? { at: parsed.data.untilAt, seq: parsed.data.untilSeq }
            : null
        const page = engine.getMessagesPage(sessionId, {
            limit,
            before,
            after,
            until,
            epoch: parsed.data.epoch ?? null
        })
        const preview = c.req.query('output') === 'preview'
        const media = c.req.query('media') === 'reference'
        if (!preview && !media) return c.json(page)
        return c.json({ ...page, messages: page.messages.map(message => {
            const projected = preview ? previewCommand(message) : message
            return withToolFallback(media ? runnerMediaReferences(projected) : projected, sessionResult.session.agentState)
        }) })
    })

    app.get('/sessions/:id/messages/:messageId/output', (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) return engine
        const session = requireSessionFromParam(c, engine)
        if (session instanceof Response) return session
        const revision = c.req.query('revision')
        if (!revision || !/^\d+$/.test(revision) || !Number.isSafeInteger(Number(revision))) {
            return c.json({ error: 'Invalid output revision' }, 400)
        }
        const message = engine.getVisibleMessage(session.sessionId, c.req.param('messageId'))
        if (!message) return c.json({ error: 'Message unavailable' }, 404)
        if ((message.contentRevision ?? 0) !== Number(revision)) return c.json({ error: 'Message changed' }, 409)
        const result = runnerMediaResult(message)
        if (result) return c.json({ result })
        const command = runnerCommand(message)
        if (!command) return c.json({ error: 'Command output unavailable' }, 404)
        return c.json({ stdout: command.stdout })
    })

    app.get('/sessions/:id/messages/:messageId/context', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const page = engine.getMessageContext(sessionResult.sessionId, c.req.param('messageId'))
        return c.json(page && c.req.query('media') === 'reference' ? {
            ...page, messages: page.messages.map(message =>
                withToolFallback(runnerMediaReferences(message), sessionResult.session.agentState))
        } : page)
    })

    app.get('/sessions/:id/messages/:messageId/source-context', (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) return engine
        const session = requireSessionFromParam(c, engine)
        if (session instanceof Response) return session
        const parsed = z.string().min(1).max(1000).safeParse(c.req.param('messageId'))
        if (!parsed.success) return c.json({ error: 'Invalid source message ID' }, 400)
        const context = engine.getSourceMessageContext(session.sessionId, parsed.data)
        if (!context) return c.json({ error: 'Source message is no longer available' }, 404)
        const project = (message: DecryptedMessage) => withToolFallback(message, session.session.agentState)
        return c.json({ ...context, message: project(context.message), page: {
            ...context.page, messages: context.page.messages.map(project)
        } })
    })

    app.get('/sessions/:id/outline', (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) return engine
        const session = requireSessionFromParam(c, engine)
        if (session instanceof Response) return session
        const query = z.object({
            beforeAt: z.coerce.number().nonnegative().optional(), beforeSeq: z.coerce.number().int().nonnegative().optional(),
            epoch: z.coerce.number().int().nonnegative().optional(), stopId: z.string().max(1000).optional(), stopIds: z.string().max(64_000).optional(),
        }).safeParse(c.req.query())
        if (!query.success || (query.data.beforeAt === undefined) !== (query.data.beforeSeq === undefined)) return c.json({ error: 'Invalid outline cursor' }, 400)
        let boundaries: unknown
        try { boundaries = query.data.stopIds ? JSON.parse(query.data.stopIds) : query.data.stopId ? [query.data.stopId] : [] }
        catch { return c.json({ error: 'Invalid outline boundary' }, 400) }
        const stopIds = z.array(z.string().max(1000)).max(64).safeParse(boundaries)
        if (!stopIds.success) return c.json({ error: 'Invalid outline boundary' }, 400)
        return c.json(engine.getConversationOutline(session.sessionId, {
            kind: 'runner', beforeAt: query.data.beforeAt ?? null, beforeSeq: query.data.beforeSeq ?? null, epoch: query.data.epoch ?? null,
        }, stopIds.data))
    })

    app.delete('/sessions/:id/messages/:messageId', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }
        const sessionId = sessionResult.sessionId
        const messageId = c.req.param('messageId')

        const result = await engine.cancelQueuedMessage(sessionId, messageId)
        return c.json(result)
    })

    app.post('/sessions/:id/messages/:messageId/steer', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine, { requireActive: true })
        if (sessionResult instanceof Response) {
            return sessionResult
        }
        const sessionId = sessionResult.sessionId
        const messageId = c.req.param('messageId')

        const result = await engine.steerQueuedMessage(sessionId, messageId)
        return c.json(result)
    })

    app.post('/sessions/:id/messages/:messageId/retry', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }
        return c.json(await engine.retryIndeterminateMessage(
            sessionResult.sessionId,
            c.req.param('messageId')
        ))
    })

    app.post('/sessions/:id/messages/queued-state', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }
        const sessionId = sessionResult.sessionId

        const body = await c.req.json().catch(() => null)
        const parsed = QueuedStateRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body', issues: parsed.error.flatten() }, 400)
        }

        const localIds = [...new Set(parsed.data.localIds)]
        if (localIds.length === 0) {
            return c.json({ queuedLocalIds: [], indeterminateLocalIds: [], invokedLocalMessages: [] })
        }
        return c.json(engine.getQueuedState(sessionId, localIds))
    })

    app.post('/sessions/:id/messages', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine, { requireActive: true })
        if (sessionResult instanceof Response) {
            return sessionResult
        }
        const sessionId = sessionResult.sessionId

        const body = await c.req.json().catch(() => null)
        const parsed = SendMessageRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body', issues: parsed.error.flatten() }, 400)
        }

        // Require text or attachments
        if (!parsed.data.text && (!parsed.data.attachments || parsed.data.attachments.length === 0)) {
            return c.json({ error: 'Message requires text or attachments' }, 400)
        }

        await engine.sendMessage(sessionId, {
            text: parsed.data.text,
            localId: parsed.data.localId,
            attachments: parsed.data.attachments,
            sentFrom: 'webapp',
            scheduledAt: parsed.data.scheduledAt,
            deliveryMode: parsed.data.deliveryMode
        })
        return c.json({ ok: true })
    })

    return app
}
