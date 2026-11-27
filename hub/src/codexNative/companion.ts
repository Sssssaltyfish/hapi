import type { Context } from 'hono'
import {
    DeleteUploadRequestSchema, MessagesQuerySchema, QueuedStateRequestSchema, SendMessageRequestSchema,
    SessionModelRequestSchema, SessionModelReasoningEffortRequestSchema, UploadFileRequestSchema,
} from '@hapi/protocol'
import { nativeModelSummaries } from '@hapi/protocol/codexNativeModels'
import type { WebAppEnv } from '../web/middleware/auth'
import { attachmentInputs, deleteAttachment, uploadAttachment } from './attachments'
import { companionHistory } from './companionHistory'
import { companionDecision } from './companionRequests'
import { nativeMachineError } from './machineSettings'
import { activeNativeTurn, findQueued, nativeQueuePages, steerNativeQueued } from './queueControl'
import { queueNativeInput } from './queueInput'
import type { NativeRegistry } from './registry'
import { record, text } from './transport'

type Endpoint = NativeRegistry['endpoints'][number]

export async function nativeCompanionAction(
    c: Context<WebAppEnv>, endpoint: Endpoint, threadId: string, path: string,
): Promise<Response | undefined> {
    const { service, config } = endpoint
    const method = c.req.method
    try {
        if (path === '/messages' && method === 'GET') {
            const data = MessagesQuerySchema.safeParse(c.req.query())
            if (!data.success) return c.json({ error: 'Invalid history cursor' }, 400)
            return c.json(await companionHistory(service, threadId, data.data))
        }
        if (path === '/abort' && method === 'POST') {
            const turnId = text((await activeNativeTurn(service, threadId))?.id)
            if (!turnId) return c.json({ error: 'No active native turn' }, 409)
            await service.control(threadId, 'turn/interrupt', { turnId })
            return c.json({ success: true })
        }
        if (path === '/messages' && method === 'POST') {
            const data = SendMessageRequestSchema.safeParse(await c.req.json().catch(() => null))
            if (!data.success || (!data.data.text && !data.data.attachments?.length))
                return c.json({ error: 'Message requires text or attachments' }, 400)
            const { text: prompt, scheduledAt, attachments, deliveryMode } = data.data
            if (scheduledAt != null) return c.json({ error: 'Desktop does not support scheduled delivery' }, 409)
            const clientId = data.data.localId ?? crypto.randomUUID()
            const input = prompt ? await service.messageInput(threadId, prompt) : []
            input.push(...await attachmentInputs(service, config, threadId, (attachments ?? []).map(file => file.path)))
            const turn = deliveryMode === 'steer' ? await activeNativeTurn(service, threadId) : null
            if (turn && typeof turn.id === 'string')
                await service.control(threadId, 'turn/steer', { expectedTurnId: turn.id, input, clientUserMessageId: clientId })
            else await queueNativeInput(service, threadId, input, clientId)
            return c.json({ ok: true })
        }
        if (path === '/messages/queued-state' && method === 'POST') {
            const data = QueuedStateRequestSchema.safeParse(await c.req.json().catch(() => null))
            if (!data.success) return c.json({ error: 'Invalid queued message IDs' }, 400)
            const candidates = new Set(data.data.localIds)
            const queuedLocalIds: string[] = [], invokedLocalMessages: { localId: string; invokedAt: number }[] = []
            if (candidates.size) {
                for await (const page of nativeQueuePages(service, threadId)) {
                    for (const item of page) {
                        const id = text(item.clientUserMessageId)
                        if (id && candidates.delete(id)) queuedLocalIds.push(id)
                    }
                    if (!candidates.size) break
                }
                if (candidates.size) {
                    const { messages } = await companionHistory(service, threadId, { limit: 200 }, false)
                    for (const row of messages) {
                        if (row.localId && row.invokedAt != null && candidates.delete(row.localId))
                            invokedLocalMessages.push({ localId: row.localId, invokedAt: row.invokedAt })
                    }
                }
            }
            return c.json({ queuedLocalIds, invokedLocalMessages })
        }
        const queue = /^\/messages\/([^/]+)(\/steer)?$/.exec(path)
        if (queue && ((method === 'DELETE' && !queue[2]) || (method === 'POST' && queue[2]))) {
            const messageId = decodeURIComponent(queue[1])
            if (!messageId.startsWith('native-queue:')) return c.json({ error: 'Queued message not found' }, 404)
            const queueId = messageId.slice('native-queue:'.length)
            const item = await findQueued(service, threadId, queueId)
            const localId = text(item?.clientUserMessageId)
            if (!item || !localId) return c.json({ error: 'Queued message is no longer available' }, 409)
            if (method === 'DELETE') {
                const response = record(await service.control(threadId, 'thread/queue/delete', { queuedSubmissionId: queueId }))
                if (response.deleted !== true) return c.json({ error: 'Queued message is no longer available' }, 409)
                return c.json({ status: 'cancelled', localId })
            }
            const turnId = text((await activeNativeTurn(service, threadId))?.id)
            if (!turnId) return c.json({ error: 'No active native turn' }, 409)
            const result = await steerNativeQueued(service, threadId, item, turnId)
            if (!result) return c.json({ error: 'Cannot steer this queued message' }, 409)
            return c.json({ ...result, status: 'steered', localId })
        }
        if (path === '/abort' && method === 'POST') {
            const turnId = text((await activeNativeTurn(service, threadId))?.id)
            if (!turnId) return c.json({ error: 'No active native turn' }, 409)
            await service.control(threadId, 'turn/interrupt', { turnId })
            return c.json({ success: true })
        }
        const permission = /^\/permissions\/([^/]+)\/(approve|deny)$/.exec(path)
        if (permission && method === 'POST') {
            const id = decodeURIComponent(permission[1])
            const request = service.pendingRequests(threadId).find(request => String(request.id) === id)
            if (!request) return c.json({ error: 'Desktop request no longer pending' }, 404)
            const raw = await c.req.text()
            let body: unknown = {}
            if (raw) {
                try { body = JSON.parse(raw) } catch { return c.json({ error: 'Invalid permission response' }, 400) }
            }
            const result = companionDecision(request, permission[2] === 'approve', body)
            if (!result) return c.json({ error: 'Unsupported response for this Desktop request' }, 400)
            await service.reply(threadId, id, { result })
            return c.json({ ok: true })
        }
        if (path === '/upload' && method === 'POST') {
            const data = UploadFileRequestSchema.safeParse(await c.req.json().catch(() => null))
            if (!data.success) return c.json({ error: 'Invalid attachment' }, 400)
            const { filename, mimeType, content } = data.data
            if (Buffer.byteLength(content, 'base64') > 50 * 1024 * 1024) return c.json({ error: 'Attachment too large' }, 413)
            return c.json(await uploadAttachment(service, config, threadId, { filename, mimeType, dataBase64: content }))
        }
        if (path === '/upload/delete' && method === 'POST') {
            const data = DeleteUploadRequestSchema.safeParse(await c.req.json().catch(() => null))
            if (!data.success) return c.json({ error: 'Invalid attachment' }, 400)
            return c.json(await deleteAttachment(service, config, threadId, data.data.path))
        }
        if (path === '/codex-models' && method === 'GET') {
            const page = record(await service.call('model/list', { limit: 100 }))
            if (!Array.isArray(page.data)) throw new Error('Invalid model list')
            return c.json({ success: true, models: nativeModelSummaries(page.data) })
        }
        if ((path === '/model' || path === '/model-reasoning-effort') && method === 'POST') {
            const body = await c.req.json().catch(() => null)
            const data = (path === '/model' ? SessionModelRequestSchema : SessionModelReasoningEffortRequestSchema).safeParse(body)
            if (!data.success) return c.json({ error: 'Invalid model settings' }, 400)
            const value = 'model' in data.data ? data.data.model : data.data.modelReasoningEffort
            if (value !== null && !(path === '/model' && value === 'auto')) {
                await service.settings(threadId, path === '/model' ? { model: value } : { effort: value })
            } else {
                const page = record(await service.call('model/list', { limit: 100 }))
                const models = nativeModelSummaries(Array.isArray(page.data) ? page.data : [])
                await service.settings(threadId, current => {
                    const model = path !== '/model' && text(current.model)
                        ? models.find(model => model.id === current.model) : models.find(model => model.isDefault)
                    if (!model || (path !== '/model' && !model.defaultReasoningEffort))
                        throw new Error('Desktop did not advertise a default model or reasoning effort')
                    return path === '/model' ? { model: model.id } : { effort: model.defaultReasoningEffort }
                })
            }
            return c.json({ success: true })
        }
    } catch (error) {
        return c.json({ error: nativeMachineError(error, config) }, 502)
    }
    return undefined
}
