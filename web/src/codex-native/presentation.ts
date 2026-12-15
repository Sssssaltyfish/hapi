import type { NativeItemEntry, NativeRecord, NativeThread } from './types'
import { parseNativeQuestionReply } from '@/lib/nativeQuestionReply'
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

export function nativeToolFailed(item: NativeItemEntry['item']): boolean {
    return ['failed', 'declined', 'interrupted', 'cancelled', 'canceled'].includes(nativeState(item.status)) ||
        Boolean(item.error) || item.success === false || record(item.result).isError === true
}

export function nativeItemFinished(entry: NativeItemEntry): boolean {
    return entry.itemStreamCompleted === true || entry.completedAtMs != null ||
        (entry.item.type === 'commandExecution' && typeof entry.item.exitCode === 'number') ||
        nativeState(entry.item.status) === 'completed' || nativeToolFailed(entry.item)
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
        seen.set(entry.item.id, { ...previous, ...fields, item: entry.item } as NativeItemEntry)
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

export function nativeQuestionReplies(entries: NativeItemEntry[]): Map<string, string> {
    const answers = new Map<string, string>()
    for (const { item } of entries) {
        if (
            item.type !== 'userMessage' &&
            !(item.type === 'steeringUserMessage' && item.status === 'accepted')
        )
            continue
        for (const reply of parseNativeQuestionReply(nativeText(item.content ?? item.input)) ?? [])
            answers.set(reply.questionItemId, reply.answer)
    }
    return answers
}

export function nativeAsyncReplyTurn(activeTurn: unknown): string | undefined {
    if (activeTurn === undefined) throw new Error('Native turn state is still loading')
    const turn = record(activeTurn)
    return turn.status === 'inProgress' && typeof turn.id === 'string' ? turn.id : undefined
}
