import type { ApiClient } from '@/api/client'
import type { ContextUsage } from '@/lib/contextUsage'
import { historyBudget, historyBytes } from '@/lib/history-budget'
import { TailPrefetch } from '@/lib/history-page-cache'
import type { NativeItemEntry, NativePage } from './types'

export type NativeWindowSnapshot = {
    items: NativeItemEntry[]
    cursor: string | null
    newerCursor: string | null
    hasNewer: boolean
    browsingOlder: boolean
    contextUsage?: ContextUsage | null
    savedAt: number
}

const windows = new Map<string, NativeWindowSnapshot>()
const tail = new TailPrefetch<NativePage<NativeItemEntry>>()
const WINDOW_TTL_MS = 30 * 60 * 1000

// The canonical native session ID includes both the endpoint and the thread.
export function nativeWindowKey(api: ApiClient, sessionId: string): string {
    return JSON.stringify([api.getConversationCacheScope?.().key, sessionId])
}

export function clearNativeWindow(key: string): void {
    tail.clear(key)
    const cached = windows.get(key)
    if (cached) historyBudget.forget(cached)
    windows.delete(key)
}

export function readNativeWindow(key?: string): NativeWindowSnapshot | undefined {
    if (!key) return
    const cached = windows.get(key)
    if (!cached) return
    if (Date.now() - cached.savedAt > WINDOW_TTL_MS) {
        clearNativeWindow(key)
        return
    }
    return cached
}

export function storeNativeWindow(key: string, snapshot: NativeWindowSnapshot, revisited: boolean): void {
    clearNativeWindow(key)
    if (!snapshot.items.length) return
    windows.set(key, snapshot)
    const bytes = historyBytes(snapshot.items) + (snapshot.cursor?.length ?? 0) * 2 +
        (snapshot.newerCursor?.length ?? 0) * 2 + 256
    historyBudget.retain(snapshot, bytes, () => windows.delete(key))
    if (revisited) historyBudget.touch(snapshot)
}

export function prefetchNativeTail(api: ApiClient, sessionId: string, endpointId: string, threadId: string): void {
    const key = nativeWindowKey(api, sessionId)
    if (readNativeWindow(key)) return
    tail.start(key, async signal => api.withCodexNativeEndpoint(endpointId).getCodexNativeItems(threadId, undefined, 'desc', signal, 'preview'))
}

export function takeNativeTail(key: string, signal: AbortSignal) {
    return tail.take(key, signal)
}
