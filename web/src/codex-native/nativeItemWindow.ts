import type { NativeItemEntry } from './types'
import { mergeNativeItems, nativeItemFinished } from './presentation'
import { reconcileNativeReasoning } from './nativeReasoning'

// Codex deltas have no offsets. On attach the first read may cover only
// part of the suffix we have already received on the new connection.
function joinSnapshot(read: string, suffix: string): string {
    if (read.includes(suffix)) return read
    for (let i = read.indexOf(suffix[0], Math.max(0, read.length - suffix.length)); i >= 0; i = read.indexOf(suffix[0], i + 1)) {
        if (suffix.startsWith(read.slice(i))) return read + suffix.slice(read.length - i)
    }
    return read + suffix
}

export function reconcileLiveItem(current: NativeItemEntry, incoming: NativeItemEntry): NativeItemEntry {
    if (current.item.type !== incoming.item.type) return incoming
    // A completion event can precede a stale read, even when the daemon
    // doesn't include a status or timestamp for this item type.
    if (nativeItemFinished(current) && !nativeItemFinished(incoming)) return current
    const merged = {
        ...current, ...incoming,
        observedAtMs: current.observedAtMs ?? incoming.observedAtMs,
        startedAtMs: incoming.startedAtMs ?? current.startedAtMs,
        item: { ...current.item, ...incoming.item },
    }
    if (nativeItemFinished(incoming)) {
        delete merged.textDeltaStart
        return merged
    }
    if (current.item.type === 'reasoning') return reconcileNativeReasoning(current, merged)
    if (current.item.type !== 'agentMessage' && current.item.type !== 'plan') return merged
    const live = current.item.text
    const read = incoming.item.text
    if (typeof live !== 'string') return merged
    if (typeof read !== 'string' || live.startsWith(read)) {
        merged.item.text = live
    } else if (current.textDeltaStart !== undefined && read.startsWith(live.slice(0, current.textDeltaStart))) {
        const prefix = read.slice(0, current.textDeltaStart)
        merged.item.text = prefix + joinSnapshot(read.slice(prefix.length), live.slice(prefix.length))
        delete merged.textDeltaStart
    }
    return merged
}

export function reconcileWindow(current: NativeItemEntry[], incoming: NativeItemEntry[]) {
    const live = new Map(current
        .filter(entry => entry.itemStreamRevision !== undefined || nativeItemFinished(entry) ||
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

export type TextDelta = {
    id: string
    type: string
    turnId: string
    text: string
    revision: number
    observedAtMs: number
    joining: boolean
    canInsert: (items: NativeItemEntry[]) => boolean
}

export function appendTextDeltas(items: NativeItemEntry[], chunks: TextDelta[]) {
    const byId = new Map(items.map(entry => [entry.item.id, entry]))
    const updates: NativeItemEntry[] = []
    for (const chunk of chunks) {
        const entry = byId.get(chunk.id)
        if (entry ? nativeItemFinished(entry) || entry.item.type !== chunk.type : !chunk.canInsert(items)) continue
        const prefix = typeof entry?.item.text === 'string' ? entry.item.text : ''
        updates.push({
            observedAtMs: chunk.observedAtMs, ...entry, turnId: chunk.turnId, itemStreamRevision: chunk.revision,
            ...(!entry || chunk.joining ? { textDeltaStart: prefix.length } : {}),
            item: { ...entry?.item, id: chunk.id, type: chunk.type, text: prefix + chunk.text },
        })
    }
    return updates.length ? mergeNativeItems(items, updates, 'latest') : items
}
