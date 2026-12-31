import { createHash } from 'node:crypto'
import { z } from 'zod'
import { AGENT_MESSAGE_PAYLOAD_TYPE, isObject } from '@hapi/protocol'
import type { DecryptedMessage } from '@hapi/protocol/types'
import { record, type NativeRecord } from '../../codexNative/transport'

// A locator is data, never a file path or a bearer credential. Resolve only
// the selected media slot of an authorized message and verify its version.
export const inlinePrefix = 'hapi-inline://'
const id = z.string().min(1).max(500)
const locator = z.union([
    z.object({ turnId: id, itemId: id, index: z.int().min(-1) }).strict(),
    z.object({ messageId: id, index: z.int().nonnegative() }).strict(),
])
type Locator = z.infer<typeof locator>
const schema = z.object({ at: locator, digest: z.string().regex(/^[\w-]{43}$/) }).strict()
export type InlineRef = z.infer<typeof schema>

export function parseInline(path: string) {
    try {
        return schema.parse(JSON.parse(Buffer.from(path.slice(inlinePrefix.length), 'base64url').toString('utf8')))
    } catch { return undefined }
}

function media(value: unknown, rawImage = false) {
    if (typeof value !== 'string' || !value) return
    const match = /^data:((?:image|video|audio)\/[a-z\d.+_-]{1,64});base64,/i.exec(value)
    if (!match && !rawImage) return
    const data = match ? value.slice(match[0].length) : value
    if (!data || !/^[a-zA-Z\d+/]+={0,2}$/.test(data) || data.length % 4 === 1) return
    const mimeType = match ? match[1].toLowerCase() :
        data.startsWith('iVBORw0KGgo') ? 'image/png' : data.startsWith('/9j/') ? 'image/jpeg'
        : data.startsWith('UklGR') && Buffer.from(data.slice(0, 16), 'base64').toString('latin1', 8, 12) === 'WEBP' ? 'image/webp' : undefined
    if (!mimeType) return
    return { data, mimeType }
}

function digest(data: string) {
    return createHash('sha256').update(data).digest('base64url')
}

function reference(at: Locator, data: string) {
    const path = inlinePrefix + Buffer.from(JSON.stringify({ at, digest: digest(data) })).toString('base64url')
    return path.length <= 4096 ? path : undefined
}

function nativeInput(item: NativeRecord, index: number) {
    if (item.type === 'imageGeneration' && index === -1) return media(item.result, true)
    if (item.type !== 'userMessage' && item.type !== 'steeringUserMessage') return
    const parts = item.content ?? item.input
    if (!Array.isArray(parts)) return
    const part = record(parts[index])
    return part.type === 'image' ? media(part.url) : undefined
}

function runnerAttachments(message: DecryptedMessage) {
    const row = record(message.content)
    const payload = record(row.content)
    if (row.role !== 'user' || !Array.isArray(payload.attachments)) return
    return payload.attachments
}

function verified(ref: InlineRef, mimeType: string, value: ReturnType<typeof media>) {
    if (!value || value.mimeType !== mimeType || digest(value.data) !== ref.digest) throw new Error('Media changed')
    return value.data.padEnd(Math.ceil(value.data.length / 4) * 4, '=')
}

export function nativeInlineData(entry: NativeRecord | null, ref: InlineRef, mimeType: string) {
    return verified(ref, mimeType, nativeInput(record(entry?.item), ref.at.index))
}

export function runnerInlineData(message: DecryptedMessage | null, ref: InlineRef, mimeType: string) {
    const part = message && runnerAttachments(message)?.[ref.at.index]
    return verified(ref, mimeType, media(record(part).previewUrl))
}

// The full MCP result is already addressed by the detail dialog. Keep
// text siblings and MIME metadata intact, including in mixed-media results.
function previewResult(value: unknown) {
    if (!isObject(value) || !Array.isArray(value.content)) return
    let changed = false
    const content = value.content.map(part => {
        if (!isObject(part) || !['image', 'audio', 'video'].includes(String(part.type)) ||
            typeof part.data !== 'string' || !part.data || typeof part.mimeType !== 'string') return part
        changed = true
        return { ...part, data: undefined }
    })
    return changed ? { ...value, content } : undefined
}

export function nativeMediaReferences(entry: NativeRecord) {
    const item = record(entry.item)
    const { turnId } = entry
    const itemId = item.id
    if (typeof turnId !== 'string' || !turnId || turnId.length > 500 ||
        typeof itemId !== 'string' || !itemId || itemId.length > 500) return entry
    if (item.type === 'mcpToolCall' && item.status === 'completed' && !item.error) {
        const result = previewResult(item.result)
        if (result) return { ...entry, item: { ...item, result, historyOutput: { source: 'native', turnId, itemId, kind: 'media' } } }
    }
    if (item.type === 'imageGeneration' && item.status === 'completed') {
        const image = nativeInput(item, -1)
        if (!image) return entry
        const savedPath = item.savedPath || reference({ turnId, itemId, index: -1 }, image.data)
        if (savedPath) return { ...entry, item: { ...item, savedPath, mimeType: image.mimeType, historyMedia: true, result: undefined } }
    }
    if (item.type !== 'userMessage' && item.type !== 'steeringUserMessage') return entry
    const field = item.content == null ? 'input' : 'content'
    const parts = item[field]
    if (!Array.isArray(parts)) return entry
    let changed = false
    const content = parts.map((part, index) => {
        const value = nativeInput(item, index)
        if (!value) return part
        const url = reference({ turnId, itemId, index }, value.data)
        if (!url) return part
        changed = true
        return { ...part, url, mimeType: value.mimeType }
    })
    return changed ? { ...entry, item: { ...item, historyMedia: true, [field]: content } } : entry
}

function runnerMedia(message: DecryptedMessage) {
    const row = record(message.content)
    const payload = record(row.content)
    const data = record(payload.data)
    if (row.role !== 'agent' || payload.type !== AGENT_MESSAGE_PAYLOAD_TYPE ||
        data.type !== 'tool-call-result' || data.is_error || typeof data.callId !== 'string') return
    const result = previewResult(data.output)
    return result ? { data, result } : undefined
}

export function runnerMediaResult(message: DecryptedMessage) {
    return runnerMedia(message)?.data.output
}

export function runnerMediaReferences(message: DecryptedMessage): DecryptedMessage {
    if (!message.id || message.id.length > 500) return message
    const row = record(message.content)
    const payload = record(row.content)
    const attachments = runnerAttachments(message)
    if (attachments) {
        let changed = false
        const projected = attachments.map((part, index) => {
            const value = media(record(part).previewUrl)
            if (!value || part.mimeType !== value.mimeType) return part
            const previewUrl = reference({ messageId: message.id, index }, value.data)
            if (!previewUrl) return part
            changed = true
            return { ...part, previewUrl }
        })
        if (changed) return { ...message, content: { ...row, content: { ...payload, attachments: projected } } }
    }
    const tool = runnerMedia(message)
    if (!tool) return message
    const { data, result } = tool
    const historyOutput = { source: 'runner', messageId: message.id, revision: message.contentRevision ?? 0, kind: 'media' }
    const projected = { ...data, output: { ...result, historyOutput } }
    return { ...message, content: { ...row, content: { ...payload, data: projected } } }
}
