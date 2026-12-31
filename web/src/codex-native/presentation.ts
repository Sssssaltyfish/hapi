import { codexToolFailed } from '@/chat/codexTools'
import type { NativeItemEntry, NativeRecord, NativeThread } from './types'
import { userTextParts, type UserTextParts } from '@/chat/userText'
import { appendBlockquote } from '@/lib/responseAnnotations'

export function record(value: unknown): NativeRecord {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? (value as NativeRecord)
        : {}
}

export function nativeTitle(thread: NativeThread): string {
    return thread.name?.trim() || thread.title?.trim() || thread.preview?.trim() || thread.id
}

export function nativeState(value: unknown): string {
    if (typeof value === 'string') return value
    const state = record(value)
    return typeof state.type === 'string' ? state.type : 'unknown'
}

export function nativeItemFinished(entry: NativeItemEntry): boolean {
    return entry.itemStreamCompleted === true || entry.completedAtMs != null ||
        (entry.item.type === 'commandExecution' && typeof (entry.item.exitCode ?? entry.item.exit_code) === 'number') ||
        nativeState(entry.item.status) === 'completed' || codexToolFailed(entry.item)
}

export function nativeText(value: unknown): string {
    if (typeof value === 'string') return value
    if (Array.isArray(value))
        return value
            .map((part) => {
                if (typeof part === 'string') return part
                const item = record(part)
                return typeof item.text === 'string' ? item.text : ''
            })
            .filter(Boolean)
            .join('\n')
    return ''
}

// Preview and full results share an item id. The two snapshots are atomic:
// merging their fields would retain the preview locator on a full result.
export function preferredToolSnapshot(current: NativeItemEntry, incoming: NativeItemEntry) {
    if (current.item.type !== incoming.item.type) return
    // Media locators are lossless. Prefer them in both arrival orders so an
    // overlapping SSE replay cannot put the original bytes back in history.
    if (incoming.item.historyMedia || record(incoming.item.historyOutput).kind === 'media') return incoming.item
    if (current.item.historyMedia || record(current.item.historyOutput).kind === 'media') return current.item
    if (!current.item.historyOutput && !incoming.item.historyOutput) return
    if (incoming.item.historyOutput && !current.item.historyOutput && nativeItemFinished(current)) return current.item
    return nativeItemFinished(incoming) ? incoming.item : current.item
}

export function mergeNativeItems(
    current: NativeItemEntry[],
    incoming: NativeItemEntry[],
    direction: 'older' | 'latest',
    limit = 300
): NativeItemEntry[] {
    const combined = direction === 'older' ? [...incoming, ...current] : [...current, ...incoming]
    const seen = new Map<string, NativeItemEntry>()
    for (const entry of combined) {
        const previous = seen.get(entry.item.id)
        if (!previous || previous === entry) {
            seen.set(entry.item.id, entry)
            continue
        }
        const fields = Object.fromEntries(
            Object.entries(entry).filter(([, value]) => value !== undefined)
        )
        seen.set(entry.item.id, { ...previous, ...fields, item: preferredToolSnapshot(previous, entry) ?? entry.item } as NativeItemEntry)
    }
    const entries = [...seen.values()]
    return direction === 'older' ? entries.slice(0, limit) : entries.slice(-limit)
}

export function quoteNativeSelection(draft: string, selection: string): string {
    return appendBlockquote(draft, selection)
}

export function nativeToolSummary(item: NativeRecord): string {
    if (typeof item.tool === 'string') return item.tool
    if (typeof item.command === 'string') return item.command
    if (typeof item.name === 'string') return item.name
    return String(item.type ?? 'Tool')
}

// Native items are immutable across text batches. Avoid joining all prior
// input parts on every frame just to identify the few question replies.
const replyCache = new WeakMap<NativeRecord, { input: unknown; replies: UserTextParts['replies'] }>()

export function nativeQuestionReplies(entries: NativeItemEntry[]): Map<string, string> {
    const answers = new Map<string, string>()
    for (const { item } of entries) {
        if (
            item.type !== 'userMessage' &&
            !(item.type === 'steeringUserMessage' && item.status === 'accepted')
        )
            continue
        const input = item.content ?? item.input
        let cached = replyCache.get(item)
        if (!cached || cached.input !== input) {
            const text = nativeText(input)
            const replies = text.trimStart().startsWith('<') ? userTextParts(item, text).replies : null
            cached = { input, replies }
            replyCache.set(item, cached)
        }
        if (!cached.replies) continue
        for (const reply of cached.replies)
            answers.set(reply.questionItemId, reply.answer)
    }
    return answers
}

export function nativeAsyncReplyTurn(activeTurn: unknown): string | undefined {
    if (activeTurn === undefined) throw new Error('Native turn state is still loading')
    const turn = record(activeTurn)
    return turn.status === 'inProgress' && typeof turn.id === 'string' ? turn.id : undefined
}
