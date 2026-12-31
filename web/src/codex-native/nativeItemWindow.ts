import type { NativeItemEntry } from './types'
import { mergeNativeItems, nativeItemFinished, preferredToolSnapshot, record } from './presentation'
import { reconcileNativeReasoning } from './nativeReasoning'

export function reconcileLiveItem(current: NativeItemEntry, incoming: NativeItemEntry): NativeItemEntry {
    if (current.item.type !== incoming.item.type) return incoming
    // A completion event can precede a stale read, even when the daemon
    // doesn't include a status or timestamp for this item type.
    if (nativeItemFinished(current) && !nativeItemFinished(incoming) && !incoming.item.historyMedia) return current
    const merged = {
        ...current, ...incoming,
        observedAtMs: current.observedAtMs ?? incoming.observedAtMs,
        startedAtMs: incoming.startedAtMs ?? current.startedAtMs,
        item: preferredToolSnapshot(current, incoming) ?? { ...current.item, ...incoming.item },
    }
    if (nativeItemFinished(incoming)) {
        // A completed REST row can still contain an earlier prefix of the
        // final SSE reply. Keep its timing metadata without trimming the reply.
        if (current.itemStreamCompleted && !incoming.itemStreamCompleted &&
            (current.item.type === 'agentMessage' || current.item.type === 'plan') &&
            typeof current.item.text === 'string' && typeof incoming.item.text === 'string' &&
            current.item.text.startsWith(incoming.item.text)) merged.item.text = current.item.text
        return merged
    }
    if (current.item.type === 'reasoning') return reconcileNativeReasoning(current, merged)
    if (current.item.type !== 'agentMessage' && current.item.type !== 'plan') return merged
    const live = current.item.text
    const read = incoming.item.text
    if (typeof live !== 'string') return merged
    if (typeof read !== 'string' || live.startsWith(read)) {
        merged.item.text = live
    }
    return merged
}

export function reconcileWindow(current: NativeItemEntry[], incoming: NativeItemEntry[]) {
    const live = new Map(current
        .filter(entry => entry.itemStreamRevision !== undefined || entry.item.historyMedia || nativeItemFinished(entry) ||
            ['agentMessage', 'reasoning', 'plan'].includes(entry.item.type))
        .map(entry => [entry.item.id, entry]))
    return incoming.map(entry => {
        const prior = live.get(entry.item.id)
        return prior ? reconcileLiveItem(prior, entry) : entry
    })
}

// A page read starts with a snapshot of the window. Preserve new entries only
// if the accepted page still reaches that same edge, never across a gap.
export function prependHistory(current: NativeItemEntry[], page: NativeItemEntry[], originalEnd?: string) {
    const items = reconcileWindow(current, page)
    if (!originalEnd || items.at(-1)?.item.id !== originalEnd) return items
    const end = current.findIndex(entry => entry.item.id === originalEnd)
    if (end < 0 || end === current.length - 1) return items
    return mergeNativeItems(items, current.slice(end + 1), 'latest')
}

export function withLiveText(items: NativeItemEntry[], live: NativeItemEntry[]) {
    return live.length ? mergeNativeItems(items, reconcileWindow(items, live), 'latest') : items
}

export function completeTurnReplies(items: NativeItemEntry[], turnId: string, summary: unknown[], revision: number, canAppend: boolean) {
    const replies: NativeItemEntry[] = []
    // A completed turn may include earlier commentary outside the loaded
    // page. Only unseen replies after the last shared item belong at the tail.
    const known = new Map(items.map(entry => [entry.item.id, entry]))
    const overlap = summary.findLastIndex(value => {
        const id = record(value).id
        return typeof id === 'string' && known.has(id)
    })
    for (const [index, value] of summary.entries()) {
        const item = record(value)
        if (item.type !== 'agentMessage' || typeof item.id !== 'string' || typeof item.text !== 'string' || !item.text) continue
        const previous = known.get(item.id)
        if (!previous && (!canAppend || index <= overlap)) continue
        if (previous && nativeItemFinished(previous) && typeof previous.item.text === 'string' &&
            (previous.item.text === item.text || !item.text.startsWith(previous.item.text))) continue
        replies.push({ ...previous, turnId, item: { ...previous?.item, ...item, type: item.type, id: item.id },
            itemStreamRevision: revision, itemStreamCompleted: true })
    }
    return replies.length ? mergeNativeItems(items, replies, 'latest') : items
}
