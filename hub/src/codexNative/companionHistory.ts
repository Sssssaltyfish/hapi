import { randomInt } from 'node:crypto'
import type { DecryptedMessage } from '@hapi/protocol'
import type { MessagesQuery, MessagesResponse } from '@hapi/protocol/apiTypes'
import type { NativeService } from './service'
import { record, text, type NativeRecord } from './transport'

function inputText(value: unknown): string {
    if (!Array.isArray(value)) return text(value) ?? ''
    return value.map(value => {
        if (typeof value === 'string') return value
        const part = record(value)
        return text(part.text)
        ?? (part.type === 'localImage' || part.type === 'image' ? '[Image]' : text(part.name) ?? '')
    }).filter(Boolean).join('\n')
}

export function queuedMessage(item: NativeRecord): DecryptedMessage | undefined {
    const localId = text(item.clientUserMessageId), id = text(item.id)
    if (!id || !localId) return
    return {
        id: 'native-queue:' + id, localId, seq: null, createdAt: Number(item.createdAtMs ?? 0), invokedAt: null,
        content: { role: 'user', content: { type: 'text', text: inputText(item.input) }, meta: { sentFrom: 'cli' } },
    }
}

function messagesFor(entry: NativeRecord): DecryptedMessage[] {
    const item = record(entry.item), id = text(item.id)
    if (!id) return []
    const createdAt = Number(entry.startedAtMs ?? entry.completedAtMs ?? entry.observedAtMs ?? 0)
    const base = { id: 'native:' + id, seq: null, localId: null, createdAt, invokedAt: createdAt }
    if (item.type === 'userMessage' || item.type === 'steeringUserMessage') {
        if (item.type === 'steeringUserMessage' && item.status !== 'accepted') return []
        return [{ ...base, localId: text(item.clientId) ?? text(item.clientUserMessageId) ?? null,
            content: { role: 'user', content: { type: 'text', text: inputText(item.content ?? item.input) }, meta: { sentFrom: 'cli' } } }]
    }
    const agent = (suffix: string, data: NativeRecord): DecryptedMessage => ({
        ...base, id: base.id + suffix, content: { role: 'agent', content: { type: 'codex',
            data: { ...data, id: base.id + suffix, turn_id: entry.turnId } }, meta: { sentFrom: 'cli' } },
    })
    if (item.type === 'agentMessage' || item.type === 'plan') {
        const questions = Array.isArray(item.questions) ? item.questions.map(question => text(record(question).title)) : []
        const message = [inputText(item.text), ...questions].filter(Boolean).join('\n\n')
        return [agent('', { type: 'message', message })]
    }
    if (item.type === 'reasoning')
        return [agent('', { type: 'reasoning', message: inputText(item.summary) })]
    const name = item.type === 'commandExecution' ? 'CodexBash' : item.type === 'fileChange' ? 'CodexPatch'
        : item.type === 'mcpToolCall' ? 'mcp__' + item.server + '__' + item.tool : String(item.tool ?? item.type)
    const input = item.type === 'commandExecution' ? { command: item.command, cwd: item.cwd } : item.arguments ?? item
    const result = [agent(':call', { type: 'tool-call', callId: base.id, name, input })]
    if (entry.completedAtMs != null || ['completed', 'failed', 'declined'].includes(String(item.status))) {
        result.push(agent(':result', { type: 'tool-call-result', callId: base.id,
            output: item.aggregatedOutput ?? item.result ?? item.output ?? item.error ?? { status: item.status },
            is_error: item.status === 'failed' || item.status === 'declined' }))
    }
    return result
}

type CursorState = {
    epoch: number
    tail: number
    sequences: Map<string, number>
    older: Map<string, Before>
}
type Before = { cursor?: string; rank: number; item?: { turnId: string; id: string; remaining: number } }
const services = new WeakMap<NativeService, Map<string, CursorState>>()
function remember<K, V>(map: Map<K, V>, key: K, value: V, max: number) {
    map.delete(key)
    map.set(key, value)
    if (map.size > max) map.delete(map.keys().next().value!)
}
function cursors(native: NativeService, threadId: string) {
    let threads = services.get(native)
    if (!threads) services.set(native, threads = new Map())
    const epoch = randomInt(1, 0x7fffffff)
    const state: CursorState = threads.get(threadId) ?? {
        epoch, tail: 2 ** 36 + epoch * 65536, sequences: new Map(), older: new Map(),
    }
    remember(threads, threadId, state, 64)
    return state
}

/** Only cursor locators and numeric ranks survive the request; contents always come from Codex. */
export async function companionHistory(native: NativeService, threadId: string, query: MessagesQuery, includeQueue = true): Promise<MessagesResponse> {
    const state = cursors(native, threadId)
    const anchor = query.beforeSeq === undefined ? undefined : state.older.get(query.beforeAt + '/' + query.beforeSeq)
    const limit = query.limit ?? 50
    let cursor = anchor?.cursor
    let next: Before | undefined
    let messages: DecryptedMessage[] = []
    if (anchor?.item) {
        const { turnId, id, remaining } = anchor.item
        const entry = await native.item(threadId, turnId, id)
        if (!entry) return companionHistory(native, threadId, { limit }).then(result => ({
            ...result, page: { ...result.page, reset: true },
        }))
        messages = messagesFor(entry).slice(0, remaining).map((row, index) => ({ ...row, seq: anchor.rank + index }))
        if (cursor) next = { cursor, rank: anchor.rank }
    } else {
        // Every current record projects at most two rows (tool call and result).
        // Skip pages containing only ineligible steering records without losing older history.
        const seen = new Set<string>()
        do {
            const page = record(await native.items(threadId, {
                limit: Math.min(100, Math.max(1, Math.floor(limit / 2))), sortDirection: 'desc', ...(cursor ? { cursor } : {}),
            }))
            if (!Array.isArray(page.data)) throw new Error('Invalid native history response')
            const entries = page.data.map(record).reverse()
            const overlap = entries.findIndex(entry => state.sequences.has(String(record(entry.item).id)))
            // Reserve two positions per item so an in-progress tool can gain a result
            // without changing the ranks of messages that followed its call.
            const stride = 2
            const start = overlap >= 0
                ? state.sequences.get(String(record(entries[overlap].item).id))! - overlap * stride
                : anchor ? anchor.rank - entries.length * stride : state.tail + stride
            entries.forEach((entry, index) => {
                const id = text(record(entry.item).id)
                if (!id) throw new Error('Native item has no identity')
                const rank = start + index * stride
                remember(state.sequences, id, rank, 4096)
                state.tail = Math.max(state.tail, rank)
                messages.push(...messagesFor(entry).map((row, part) => ({ ...row, seq: rank + part })))
            })
            cursor = text(page.nextCursor)
            if (cursor && seen.has(cursor)) throw new Error('Native history pagination did not advance')
            if (cursor) seen.add(cursor)
            if (cursor) next = { cursor, rank: start }
            else next = undefined
            if (messages.length > limit) {
                const entry = entries[0], turnId = text(entry.turnId), id = text(record(entry.item).id)
                if (!turnId || !id) throw new Error('Native item has no turn locator')
                const remaining = messages.length - limit
                next = { cursor, rank: start, item: { turnId, id, remaining } }
                messages = messages.slice(remaining)
            }
            if (!messages.length && cursor && seen.size >= 8) throw new Error('Native history exceeded the empty-page read limit')
        } while (!messages.length && cursor)
    }
    const oldest = messages[0], newest = messages.at(-1)
    if (next && oldest?.seq != null) remember(state.older, oldest.createdAt + '/' + oldest.seq, next, 256)
    if (query.afterSeq !== undefined && (query.epoch === undefined || query.epoch === state.epoch)) {
        const index = messages.findIndex(row => row.seq === query.afterSeq && row.createdAt === query.afterAt)
        const end = query.untilSeq === undefined ? messages.length - 1
            : messages.findIndex(row => row.seq === query.untilSeq && row.createdAt === query.untilAt)
        if (index !== -1 && end >= index) {
            const delta = messages.slice(index + 1, end + 1), last = messages[end]
            return { messages: delta, page: { direction: 'after', epoch: state.epoch, limit, reset: false,
                nextBeforeAt: null, nextBeforeSeq: null, nextAfterAt: last.createdAt, nextAfterSeq: last.seq,
                snapshotHeadAt: last.createdAt, snapshotHeadSeq: last.seq, hasMore: false,
            } }
        }
    }
    if (!anchor && includeQueue) {
        const queue = record(await native.control(threadId, 'thread/queue/list', { limit: 100 }))
        if (!Array.isArray(queue.data)) throw new Error('Invalid native queue response')
        for (const item of queue.data.map(record)) {
            const row = queuedMessage(item)
            if (row) messages.push(row)
        }
    }
    return { messages, page: { direction: anchor ? 'before' : 'latest', epoch: state.epoch, limit,
        // An after-position outside this bounded snapshot, or an evicted older cursor,
        // uses the mobile protocol's ordinary replacement snapshot.
        reset: query.afterSeq !== undefined || (query.beforeSeq !== undefined && !anchor),
        nextBeforeAt: oldest?.createdAt ?? null, nextBeforeSeq: oldest?.seq ?? null,
        nextAfterAt: null, nextAfterSeq: null, snapshotHeadAt: newest?.createdAt ?? null,
        snapshotHeadSeq: newest?.seq ?? null, hasMore: Boolean(next),
    } }
}
