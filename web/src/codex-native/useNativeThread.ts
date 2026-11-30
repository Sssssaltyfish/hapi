import { startTransition, useCallback, useEffect, useRef, useState } from 'react'
import type { ApiClient } from '@/api/client'
import type { NativeEvent, NativeItemEntry, NativePage, NativeRecord, NativeRequest, NativeTurnContextPage } from './types'
import { mergeNativeItems, record } from './presentation'
import { clearConversationReadingPosition, getConversationReadingPosition } from '@/lib/conversation-reading-position'
import { HISTORY_PREFETCH_MAX_PAGES, HistoryPageCache, type HistoryDirection } from '@/lib/history-page-cache'
import { codexContextUsage, type ContextUsage } from '@/lib/contextUsage'
import { nativeReasoningParts, reconcileNativeReasoning } from './nativeReasoning'

type NativeWindowSnapshot = { items: NativeItemEntry[]; cursor: string | null; newerCursor: string | null; hasNewer: boolean; browsingOlder: boolean; savedAt: number; contextUsage?: ContextUsage | null }
type NativeWindow = { items: NativeItemEntry[]; historyDirection?: HistoryDirection }
const windowCache = new Map<string, NativeWindowSnapshot>()
const MAX_CACHED_WINDOWS = 12
const WINDOW_TTL_MS = 30 * 60 * 1000

function inProgressTurnId(value: unknown): string | undefined {
    const turn = record(value)
    return turn.status === 'inProgress' && typeof turn.id === 'string' ? turn.id : undefined
}

function streamRevision(entry: NativeItemEntry): number | undefined {
    const revision = entry.reasoningStreamRevision ?? entry.itemStreamRevision
    return typeof revision === 'number' ? revision : undefined
}

function reconcileLiveItem(current: NativeItemEntry, incoming: NativeItemEntry): NativeItemEntry {
    if (current.item.type === 'reasoning') return reconcileNativeReasoning(current, incoming)
    if ((current.item.type !== 'agentMessage' && current.item.type !== 'plan') ||
        current.item.type !== incoming.item.type || incoming.completedAtMs != null || incoming.textStreamCompleted) return incoming
    const live = current.item.text
    const read = incoming.item.text
    const keepLive = typeof live === 'string' &&
        (current.textStreamCompleted || typeof read !== 'string' || live.startsWith(read))
    return { ...current, ...incoming, itemStreamRevision: incoming.itemStreamRevision ?? current.itemStreamRevision,
        item: { ...current.item, ...incoming.item, text: keepLive ? live : read } }
}

function readCachedWindow(key?: string): NativeWindowSnapshot | null {
    if (!key) return null
    const cached = windowCache.get(key)
    if (cached && Date.now() - cached.savedAt <= WINDOW_TTL_MS) return cached
    windowCache.delete(key)
    return null
}

export function useNativeThread(api: ApiClient, id: string, enabled = true, cacheKey?: string, preserveHistory = false) {
    const windowKey = cacheKey && JSON.stringify([api.getConversationCacheScope?.().key, cacheKey])
    const cached = useRef(readCachedWindow(windowKey))
    const restoreHistory = useRef(preserveHistory).current
    const [detail, setDetail] = useState<NativeRecord>({})
    const settingsRevision = useRef(0)
    const statusRevision = useRef(0)
    const activeTurnRevision = useRef(0)
    const activeLiveTurn = useRef<string | undefined>(undefined)
    const [contextUsage, setContextUsage] = useState<ContextUsage | null>(cached.current?.contextUsage ?? null)
    const [{ items, historyDirection }, setWindow] = useState<NativeWindow>(() => {
        if (cacheKey && preserveHistory && !cached.current) clearConversationReadingPosition(cacheKey)
        return { items: cached.current?.items ?? [] }
    })
    const setItems = useCallback((update: (items: NativeItemEntry[]) => NativeItemEntry[]) => {
        startTransition(() => {
            setWindow(current => {
                const items = update(current.items)
                if (items === current.items) return current
                // Live updates and overlapping reads can share a commit with an
                // accepted page. Only a source-window replacement clears its proof.
                return { ...current, items }
            })
        })
    }, [])
    const itemsRef = useRef(items)
    itemsRef.current = items
    const [cursor, setCursor] = useState<string | null>(cached.current?.cursor ?? null)
    const [newerCursor, setNewerCursor] = useState<string | null>(cached.current?.newerCursor ?? null)
    const [loading, setLoading] = useState(true)
    const [olderLoading, setOlderLoading] = useState(false)
    const [error, setError] = useState('')
    const [connected, setConnected] = useState(false)
    const [historyResetRevision, setHistoryResetRevision] = useState(0)
    const [requests, setRequests] = useState<NativeRequest[]>([])
    const eventListeners = useRef(new Set<(event: NativeEvent) => void>())
    const subscribeEvents = useCallback((listener: (event: NativeEvent) => void) => {
        eventListeners.current.add(listener)
        return () => { eventListeners.current.delete(listener) }
    }, [])
    const [hasNewer, setHasNewer] = useState(Boolean(cached.current && preserveHistory && (cached.current.hasNewer ?? true)))
    const browsingOlder = useRef(Boolean(cached.current && preserveHistory))
    const [includesLiveTail, setIncludesLiveTail] = useState(!browsingOlder.current || cached.current?.hasNewer === false)
    const liveTailIncluded = useRef(includesLiveTail)
    const updateLiveTail = useCallback((included: boolean) => {
        liveTailIncluded.current = included
        setIncludesLiveTail(included)
    }, [])
    const historyGeneration = useRef(0)
    const olderRequest = useRef<symbol | null>(null)
    const continuedHistoryEdge = useRef<HistoryDirection | null>(null)
    const canContinueHistoryEdge = useCallback((direction: HistoryDirection) =>
        browsingOlder.current && !olderRequest.current && continuedHistoryEdge.current === direction, [])
    const olderPreviousBrowsing = useRef<boolean | null>(null)
    const alive = useRef(true)
    const refreshing = useRef<symbol | null>(null)
    const seekController = useRef<AbortController | null>(null)
    const historyPages = useRef(new HistoryPageCache<NativePage<NativeItemEntry>>({ items: 900, bytes: 6 * 1024 * 1024 }))
    const tailRevision = useRef(0)
    const latestTailId = useRef<string | undefined>(undefined)
    const pageTailVersions = useRef(new WeakMap<NativePage<NativeItemEntry>, number>())
    const boundaries = useRef(new Map<string, { older?: string | null; newer?: string | null }>())
    const rememberPage = useCallback((page: NativeTurnContextPage, direction: HistoryDirection) => {
        const first = direction === 'older' ? page.data.at(-1) : page.data[0]
        const last = direction === 'older' ? page.data[0] : page.data.at(-1)
        const remember = (entry: NativeItemEntry | undefined, side: HistoryDirection, value: string | null | undefined) => {
            if (!entry || value === undefined) return
            const id = entry.item.id
            boundaries.current.set(id, { ...boundaries.current.get(id), [side]: value })
        }
        remember(first, 'older', direction === 'older' ? page.nextCursor : page.backwardsCursor)
        remember(last, 'newer', direction === 'newer' ? page.nextCursor ?? undefined : page.backwardsCursor ?? page.newerResumeCursor)
        while (boundaries.current.size > 128) boundaries.current.delete(boundaries.current.keys().next().value!)
    }, [])
    const readPage = useCallback(async (direction: HistoryDirection, pageCursor: string) => {
        const generation = historyGeneration.current
        const version = tailRevision.current
        const page = await historyPages.current.read(JSON.stringify([api.getConversationCacheScope?.().key, id, direction, pageCursor, 50]),
            signal => api.getCodexNativeItems(id, pageCursor, direction === 'older' ? 'desc' : 'asc', signal).then(page => {
                pageTailVersions.current.set(page, version)
                return page
            }),
            page => page.data.length,
            () => true,
            // Completed neighbor pages remain reusable while new live items
            // invalidate only cached responses that reached the moving end.
            page => direction === 'older' || page.nextCursor !== null || pageTailVersions.current.get(page) === tailRevision.current)
        if (generation === historyGeneration.current) rememberPage(page, direction)
        return page
    }, [api, id, rememberPage])
    const prefetchFrom = useCallback(async (direction: HistoryDirection, start: string | null, pages = 1) => {
        const generation = historyGeneration.current
        let next = start
        try {
            for (let count = 0; next && count < Math.min(HISTORY_PREFETCH_MAX_PAGES, pages); count++) {
                const requested = next
                const page = await readPage(direction, requested)
                if (!alive.current || generation !== historyGeneration.current || page.nextCursor === requested) break
                next = page.nextCursor
            }
        } catch { /* Speculation must not change the reader's loading/error state. */ }
    }, [readPage])
    const prefetch = useCallback((direction: HistoryDirection, pages = 1) => prefetchFrom(direction, direction === 'older' ? cursor : newerCursor, pages), [cursor, newerCursor, prefetchFrom])
    useEffect(() => {
        if (!windowKey || items.length === 0) return
        windowCache.delete(windowKey)
        // Stream revisions only order events against reads in this hook instance.
        const cachedItems = items.slice(0, 300).map(({ reasoningStreamRevision, reasoningStreamCompleted, itemStreamRevision, textStreamCompleted, ...entry }) => entry)
        windowCache.set(windowKey, { items: cachedItems, cursor, newerCursor, hasNewer, browsingOlder: browsingOlder.current, savedAt: Date.now(), contextUsage })
        while (windowCache.size > MAX_CACHED_WINDOWS) windowCache.delete(windowCache.keys().next().value!)
    }, [windowKey, items, cursor, newerCursor, hasNewer, contextUsage])
    const applySettings = useCallback((settings: NativeRecord) => {
        // This is a confirmed daemon response, also used when SSE is reconnecting.
        settingsRevision.current += 1
        setDetail(current => ({ ...current, threadSettings: settings }))
    }, [])

    const refreshDetail = useCallback(async () => {
        const revision = settingsRevision.current
        const status = statusRevision.current
        const response = await api.getCodexNativeThread(id)
        if (alive.current) setDetail(current => ({ ...current, ...response,
            ...(status !== statusRevision.current && current.thread && response.thread
                ? { thread: { ...record(response.thread), status: record(current.thread).status } } : {}),
            ...(revision !== settingsRevision.current ? { threadSettings: current.threadSettings } : {}) }))
    }, [api, id])

    const refreshActiveTurn = useCallback(async () => {
        const revision = ++activeTurnRevision.current
        const response = await api.getCodexNativeActiveTurn(id)
        if (alive.current && revision === activeTurnRevision.current) {
            activeLiveTurn.current = inProgressTurnId(response.activeTurn)
            setDetail(current => ({ ...current, activeTurn: response.activeTurn }))
        }
    }, [api, id])

    const latest = useCallback(async (reset = false) => {
        if (refreshing.current && !reset) return
        if (reset) {
            // Return to latest replaces the history window. An older page may
            // still arrive, but no longer owns this window or its loading state.
            historyGeneration.current += 1
            seekController.current?.abort()
            seekController.current = null
            olderRequest.current = null
            olderPreviousBrowsing.current = null
            browsingOlder.current = false
            setOlderLoading(false)
            setLoading(true)
            historyPages.current.clear()
            boundaries.current.clear()
        }
        const generation = historyGeneration.current
        const revision = tailRevision.current
        const request = Symbol('latest-page')
        refreshing.current = request
        const isCurrent = () => alive.current && generation === historyGeneration.current && refreshing.current === request
        try {
            const page = await api.getCodexNativeItems(id)
            if (!isCurrent()) return
            if (latestTailId.current !== page.data[0]?.item.id) tailRevision.current += 1
            latestTailId.current = page.data[0]?.item.id
            rememberPage(page, 'older')
            const applyLatest = () => setWindow(({ items: current }) => {
                const incoming = [...page.data].reverse()
                const previous = new Map(current.map(entry => [entry.item.id, entry]))
                const incomingIds = new Set(incoming.map(entry => entry.item.id))
                const pageEnd = current.findIndex(entry => entry.item.id === incoming.at(-1)?.item.id)
                const streamed = current.filter((entry, index) => {
                    const version = streamRevision(entry)
                    return version !== undefined && !incomingIds.has(entry.item.id) && (version > revision ||
                        (!reset && (!incoming.length || (pageEnd !== -1 && index > pageEnd) ||
                            entry.turnId !== undefined && entry.turnId === activeLiveTurn.current)))
                })
                const items = mergeNativeItems(incoming.map(entry => {
                    const live = previous.get(entry.item.id)
                    return live && streamRevision(live) !== undefined ? reconcileLiveItem(live, entry) : entry
                }), streamed, 'latest')
                return { items }
            })
            if (reset) {
                browsingOlder.current = false
                continuedHistoryEdge.current = null
                updateLiveTail(true)
                setHasNewer(false)
                applyLatest()
                setCursor(page.nextCursor)
                setNewerCursor(page.backwardsCursor ?? null)
            } else if (browsingOlder.current) {
                const incoming = [...page.data].reverse()
                const current = itemsRef.current
                const currentEnd = current.at(-1)?.item.id
                const incomingEnd = incoming.at(-1)?.item.id
                const overlap = incoming.findIndex(entry => entry.item.id === currentEnd)
                const coversEnd = current.some(entry => entry.item.id === incomingEnd)
                const activeTurnId = activeLiveTurn.current
                // A background read can extend a retained live process. Ordinary
                // newer history still arrives through the explicit forward cursor.
                const canExtend = liveTailIncluded.current && overlap >= 0 && !olderRequest.current &&
                    activeTurnId !== undefined && current.at(-1)?.turnId === activeTurnId &&
                    incoming.slice(overlap + 1).every(entry => entry.turnId === activeTurnId)
                if (!olderRequest.current && incomingEnd !== undefined) {
                    updateLiveTail(coversEnd || canExtend)
                    setHasNewer(!coversEnd && !canExtend)
                }
                const updates = new Map(incoming.map(entry => [entry.item.id, entry]))
                setItems(previous => {
                    let changed = false
                    const updated = previous.map(entry => {
                        const read = updates.get(entry.item.id)
                        if (!read || (typeof entry.itemStreamRevision === 'number' && entry.itemStreamRevision > revision)) return entry
                        changed = true
                        return reconcileLiveItem(entry, read)
                    })
                    if (!canExtend) return changed ? updated : previous
                    const end = incoming.findIndex(entry => entry.item.id === previous.at(-1)?.item.id)
                    return end < 0 || end === incoming.length - 1
                        ? (changed ? updated : previous) : mergeNativeItems(updated, incoming.slice(end + 1), 'latest')
                })
            } else {
                continuedHistoryEdge.current = null
                updateLiveTail(true)
                applyLatest()
                setCursor(page.nextCursor)
                setNewerCursor(page.backwardsCursor ?? null)
            }
            setError('')
        } catch (error) {
            if (isCurrent()) setError(String(error))
        } finally {
            if (isCurrent()) {
                refreshing.current = null
                setLoading(false)
            }
        }
    }, [api, id, rememberPage, setItems, updateLiveTail])

    const readHistory = useCallback(async (direction: 'older' | 'newer', beforeApply?: (entries: NativeItemEntry[]) => boolean) => {
        const initialCursor = direction === 'older' ? cursor : newerCursor
        if (!initialCursor || olderRequest.current) return null
        const generation = historyGeneration.current
        const request = Symbol(`${direction}-page`)
        olderRequest.current = request
        const isCurrent = () => alive.current && generation === historyGeneration.current && olderRequest.current === request
        const wasBrowsingOlder = browsingOlder.current
        olderPreviousBrowsing.current = wasBrowsingOlder
        browsingOlder.current = true
        setOlderLoading(true)
        try {
            const currentItems = itemsRef.current
            const known = new Set(currentItems.map(entry => entry.item.id))
            let pageCursor: string | null = initialCursor
            let lastRequestedCursor = initialCursor
            let oppositeCursor: string | null = null
            let nextItems = currentItems
            let lastPage: NativePage<NativeItemEntry> | null = null
            for (let pages = 0; pages < 8 && pageCursor; pages++) {
                lastRequestedCursor = pageCursor
                const page: NativePage<NativeItemEntry> = await readPage(direction, pageCursor)
                lastPage = page
                if (!isCurrent()) return null
                if (page.nextCursor === pageCursor) throw new Error('Native history cursor did not advance')
                const incoming = direction === 'older' ? [...page.data].reverse() : page.data
                const added = incoming.some(entry => !known.has(entry.item.id))
                if (added) nextItems = mergeNativeItems(nextItems, incoming, direction === 'older' ? 'older' : 'latest')
                else {
                    const updates = new Map(incoming.map(entry => [entry.item.id, entry]))
                    nextItems = nextItems.map(entry => updates.get(entry.item.id) ?? entry)
                }
                pageCursor = page.nextCursor
                oppositeCursor = page.backwardsCursor ?? null
                // A reverse cursor may overlap the retained window. Advance
                // through that overlap without exposing empty paging steps.
                if (added) break
            }
            const accepted = beforeApply ? beforeApply(nextItems) : true
            if (!isCurrent()) return null
            if (!accepted) { browsingOlder.current = wasBrowsingOlder; return null }
            // The daemon can advance through pages with no renderable rows.
            // A retained projection is then behind this raw history edge.
            continuedHistoryEdge.current = pageCursor && pageCursor !== initialCursor ? direction : null
            setWindow(current => {
                const live = new Map(current.items.filter(entry => streamRevision(entry) !== undefined).map(entry => [entry.item.id, entry]))
                return { items: nextItems.map(entry => {
                    const prior = live.get(entry.item.id)
                    return prior ? reconcileLiveItem(prior, entry) : entry
                }), historyDirection: direction }
            })
            const firstBoundary = boundaries.current.get(nextItems[0]?.item.id)
            const lastId = nextItems.at(-1)?.item.id
            const lastBoundary = lastId ? boundaries.current.get(lastId) : undefined
            const hasMore = Boolean(pageCursor) || (direction === 'newer' && lastPage !== null && pageTailVersions.current.get(lastPage) !== tailRevision.current)
            if (direction === 'older') {
                setCursor(pageCursor)
                const previousEnd = currentItems.at(-1)?.item.id
                if (previousEnd && !nextItems.some(entry => entry.item.id === previousEnd)) {
                    updateLiveTail(false)
                    const forward = lastBoundary?.newer === undefined ? oppositeCursor : lastBoundary.newer
                    setNewerCursor(forward)
                    setHasNewer(Boolean(forward))
                    void prefetchFrom('newer', forward)
                }
            } else {
                // Keep the server-issued end cursor reusable if new messages
                // arrive while this reader remains in history mode.
                setNewerCursor(pageCursor ?? lastRequestedCursor)
                setHasNewer(hasMore)
                updateLiveTail(!hasMore)
                const previousStart = currentItems[0]?.item.id
                if (previousStart && !nextItems.some(entry => entry.item.id === previousStart)) {
                    const backward = firstBoundary?.older === undefined ? oppositeCursor : firstBoundary.older
                    setCursor(backward)
                    void prefetchFrom('older', backward)
                }
            }
            if (pageCursor && pageCursor !== initialCursor) void prefetchFrom(direction, pageCursor)
            setError('')
            return { items: nextItems, nextCursor: pageCursor, hasMore }
        } catch (error) {
            if (isCurrent()) {
                browsingOlder.current = wasBrowsingOlder
                setError(String(error))
            }
            return null
        } finally {
            if (isCurrent()) {
                olderRequest.current = null
                olderPreviousBrowsing.current = null
                setOlderLoading(false)
            }
        }
    }, [cursor, newerCursor, readPage, prefetchFrom, updateLiveTail])
    const older = useCallback((beforeApply?: (entries: NativeItemEntry[]) => boolean) => readHistory('older', beforeApply), [readHistory])
    const newer = useCallback((beforeApply?: (entries: NativeItemEntry[]) => boolean) => readHistory('newer', beforeApply), [readHistory])

    const seekFrom = useCallback(async (
        load: (signal: AbortSignal) => Promise<NativeTurnContextPage>,
        accepts: (entries: NativeItemEntry[]) => boolean
    ) => {
        historyGeneration.current += 1
        seekController.current?.abort()
        const controller = new AbortController()
        seekController.current = controller
        // A seek changes the materialized neighborhood, not the history. Keep
        // completed neighbor pages warm for reverse scrolling. Rollback/latest
        // resets own invalidation of these transport caches.
        olderRequest.current = null
        olderPreviousBrowsing.current = null
        refreshing.current = null
        const generation = historyGeneration.current
        const request = Symbol('seek-page')
        olderRequest.current = request
        const isCurrent = () => alive.current && generation === historyGeneration.current && olderRequest.current === request
        setOlderLoading(true)
        setLoading(false)
        try {
            const page = await load(controller.signal)
            if (!isCurrent()) {
                return false
            }
            const entries = [...page.data].reverse().slice(0, 300)
            if (!accepts(entries) || !isCurrent()) {
                return false
            }
            rememberPage(page, 'older')
            browsingOlder.current = true
            continuedHistoryEdge.current = null
            setWindow({ items: entries })
            setCursor(page.nextCursor)
            setNewerCursor(page.backwardsCursor ?? page.newerResumeCursor ?? null)
            setHasNewer(Boolean(page.backwardsCursor))
            updateLiveTail(page.backwardsCursor === null)
            setError('')
            return true
        } catch (error) {
            if (controller.signal.aborted || !isCurrent()) {
                return false
            }
            throw error
        } finally {
            if (seekController.current === controller) {
                seekController.current = null
            }
            if (isCurrent()) {
                olderRequest.current = null
                setOlderLoading(false)
            }
        }
    }, [rememberPage, updateLiveTail])
    const seek = useCallback((pageCursor: string | null, accepts: (entries: NativeItemEntry[]) => boolean) => (
        seekFrom(signal => api.getCodexNativeItems(id, pageCursor ?? undefined, 'desc', signal), accepts)
    ), [api, id, seekFrom])
    const seekTurn = useCallback((turnId: string, itemId: string, accepts: (entries: NativeItemEntry[]) => boolean) => (
        seekFrom(signal => api.getCodexNativeTurnContext(id, turnId, itemId, signal), accepts)
    ), [api, id, seekFrom])

    const cancelOlder = useCallback(() => {
        if (!olderRequest.current) return
        if (olderPreviousBrowsing.current !== null) browsingOlder.current = olderPreviousBrowsing.current
        olderPreviousBrowsing.current = null
        historyGeneration.current += 1
        seekController.current?.abort()
        seekController.current = null
        olderRequest.current = null
        refreshing.current = null
        setOlderLoading(false)
        setLoading(false)
    }, [])
    const browseHistory = useCallback(() => { browsingOlder.current = true }, [])

    useEffect(() => {
        if (!enabled) { setLoading(false); return }
        alive.current = true
        void refreshDetail().catch(error => setError(String(error)))
        void refreshActiveTurn().catch(error => setError(String(error)))
        void latest(!(cached.current && restoreHistory))
        const controller = new AbortController()
        let retry: ReturnType<typeof setTimeout> | undefined
        let refreshTimer: ReturnType<typeof setTimeout> | undefined
        let textTimer: ReturnType<typeof setTimeout> | undefined
        const liveText = new Map<string, string>()
        const pendingText = new Map<string, { type: string; turnId: string; text: string; revision: number; observedAtMs: number }>()
        let revalidateHistory = Boolean(cached.current && restoreHistory)
        const clearHistory = () => {
            pendingText.clear()
            liveText.clear()
            continuedHistoryEdge.current = null
            if (windowKey) windowCache.delete(windowKey)
            if (cacheKey) clearConversationReadingPosition(cacheKey)
            setWindow({ items: [] })
            setContextUsage(null)
            setHistoryResetRevision(value => value + 1)
            void latest(true)
        }
        const readAfterGap = async () => {
            historyPages.current.clear()
            boundaries.current.clear()
            const anchor = cacheKey ? getConversationReadingPosition(cacheKey)?.historyLocator : undefined
            if (browsingOlder.current && anchor?.kind === 'native') {
                const generation = historyGeneration.current + 1
                try {
                    if (await seekTurn(anchor.turnId, anchor.itemId, entries => entries.some(entry =>
                        entry.turnId === anchor.turnId && entry.item.id === anchor.itemId))) return
                } catch { /* The owning Desktop may have rewritten the retained neighborhood. */ }
                if (controller.signal.aborted || historyGeneration.current !== generation) return
            }
            clearHistory()
        }
        const invalidate = () => {
            if (refreshTimer) return
            refreshTimer = setTimeout(() => {
                refreshTimer = undefined
                void refreshDetail().catch(error => { if (alive.current) setError(String(error)) })
                void refreshActiveTurn().catch(error => { if (alive.current) setError(String(error)) })
                void latest()
            }, 750)
        }
        const liveInsertion = (turnId: unknown) => {
            const following = !browsingOlder.current
            const attached = liveTailIncluded.current && !olderRequest.current &&
                typeof turnId === 'string' && activeLiveTurn.current === turnId
            return (items: NativeItemEntry[]) => following || (attached && items.at(-1)?.turnId === turnId)
        }
        const flushText = () => {
            clearTimeout(textTimer)
            textTimer = undefined
            if (!pendingText.size) return
            const chunks = [...pendingText].map(([id, chunk]) => ({ id, ...chunk, canInsert: liveInsertion(chunk.turnId) }))
            pendingText.clear()
            setWindow(window => {
                const byId = new Map(window.items.map(entry => [entry.item.id, entry]))
                const updates: NativeItemEntry[] = []
                for (const chunk of chunks) {
                    const entry = byId.get(chunk.id)
                    if (entry ? entry.completedAtMs != null || entry.textStreamCompleted || entry.item.type !== chunk.type
                        : !chunk.canInsert(window.items)) continue
                    const update = { observedAtMs: chunk.observedAtMs, ...entry, turnId: chunk.turnId, itemStreamRevision: chunk.revision,
                        item: { ...entry?.item, id: chunk.id, type: chunk.type, text: chunk.text } }
                    updates.push(entry ? reconcileLiveItem(entry, update) : update)
                }
                return updates.length ? { ...window, items: mergeNativeItems(window.items, updates, 'latest') } : window
            })
        }
        const onEvent = (event: NativeEvent) => {
            if (!alive.current) return
            for (const listener of eventListeners.current) listener(event)
            if (event.method.startsWith('item/') || event.method === 'turn/started' || event.method === 'turn/completed') tailRevision.current += 1
            if (event.method === 'hapi/heartbeat' || event.method === 'thread/goal/updated' || event.method === 'thread/goal/cleared') return
            if (event.method === 'thread/rolledBack') {
                clearHistory()
                return
            }
            if (event.method === 'hapi/ready') {
                setConnected(true)
                setError('')
                settingsRevision.current += 1
                statusRevision.current += 1
                if (Object.hasOwn(event.params, 'activeTurn')) {
                    activeTurnRevision.current += 1
                    activeLiveTurn.current = inProgressTurnId(event.params.activeTurn)
                }
                if (event.params.thread) setDetail(current => ({ ...current, ...event.params }))
                if (Array.isArray(event.params.requests)) setRequests((event.params.requests as NativeRequest[]).map(request => ({ ...request, receivedAt: Date.now() })))
                if (revalidateHistory) {
                    revalidateHistory = false
                    void readAfterGap()
                }
                invalidate()
                return
            }
            if (event.method === 'thread/tokenUsage/updated') {
                if (event.params.threadId !== id) return
                const usage = codexContextUsage(event.params.tokenUsage)
                if (usage) setContextUsage(usage)
                return
            }
            if (event.method === 'thread/settings/updated') {
                if (event.params.threadId && event.params.threadId !== id) return
                settingsRevision.current += 1
                setDetail(current => ({ ...current, threadSettings: event.params.threadSettings ?? event.params.settings ?? event.params }))
                return
            }
            if (event.method === 'thread/status/changed') {
                statusRevision.current += 1
                setDetail(current => ({ ...current, thread: { ...record(current.thread), status: event.params.status } }))
                return
            }
            if (event.method === 'turn/started') {
                statusRevision.current += 1
                activeTurnRevision.current += 1
                activeLiveTurn.current = inProgressTurnId(event.params.turn)
                setDetail(current => ({ ...current, activeTurn: event.params.turn, thread: { ...record(current.thread), status: { type: 'active' } } }))
            }
            if (event.method === 'turn/completed') {
                liveText.clear()
                statusRevision.current += 1
                activeTurnRevision.current += 1
                const turnId = record(event.params.turn).id
                if (!turnId || turnId === activeLiveTurn.current) activeLiveTurn.current = undefined
                setDetail(current => {
                    const activeId = record(current.activeTurn).id
                    if (activeId && turnId && turnId !== activeId) return current
                    return { ...current, activeTurn: null, thread: { ...record(current.thread), status: { type: 'idle' } } }
                })
            }
            if (event.method === 'hapi/request') {
                const request = { ...event.params, receivedAt: Date.now() } as unknown as NativeRequest
                setRequests(current => [...current.filter(value => String(value.id) !== String(request.id)), request])
                return
            }
            if (event.method === 'hapi/requestResolved') {
                setRequests(current => current.filter(value => String(value.id) !== String(event.params.id)))
                return
            }
            if (event.method === 'item/reasoning/summaryPartAdded' || event.method === 'item/reasoning/summaryTextDelta') {
                const { itemId, turnId, summaryIndex, delta } = event.params
                const partAdded = event.method === 'item/reasoning/summaryPartAdded'
                if (typeof itemId !== 'string' || typeof turnId !== 'string' ||
                    typeof summaryIndex !== 'number' || !Number.isSafeInteger(summaryIndex) || summaryIndex < 0 ||
                    (!partAdded && typeof delta !== 'string')) return
                const revision = tailRevision.current
                const observedAtMs = Date.now()
                const text = typeof delta === 'string' ? delta : ''
                const canInsert = liveInsertion(turnId)
                setItems(current => {
                    const previous = current.find(entry => entry.item.id === itemId)
                    if (!previous && !canInsert(current)) return current
                    if (previous && (previous.item.type !== 'reasoning' || previous.completedAtMs != null ||
                        previous.reasoningStreamCompleted === true)) return current
                    const summary = nativeReasoningParts(previous?.item.summary)
                    const prior = summary[summaryIndex]
                    if (partAdded && prior !== undefined) return current
                    summary[summaryIndex] = (prior ?? '') + (partAdded ? '' : text)
                    return mergeNativeItems(current, [{
                        observedAtMs, ...previous, turnId, reasoningStreamRevision: revision,
                        item: { ...previous?.item, id: itemId, type: 'reasoning', summary },
                    }], 'latest')
                })
                return
            }
            if (event.method === 'item/agentMessage/delta' || event.method === 'item/plan/delta') {
                const { itemId, turnId, delta } = event.params
                if (typeof itemId === 'string' && typeof turnId === 'string' && typeof delta === 'string' && delta) {
                    const previous = liveText.get(itemId) ?? itemsRef.current.find(entry => entry.item.id === itemId)?.item.text
                    const text = (typeof previous === 'string' ? previous : '') + delta
                    liveText.set(itemId, text)
                    const chunk = pendingText.get(itemId)
                    if (chunk) { chunk.text = text; chunk.revision = tailRevision.current }
                    else pendingText.set(itemId, { turnId, type: event.method === 'item/plan/delta' ? 'plan' : 'agentMessage',
                        text, revision: tailRevision.current, observedAtMs: Date.now() })
                    textTimer ??= setTimeout(flushText, 50)
                }
                return
            }
            if (event.method === 'item/started' || event.method === 'item/completed' || event.method === 'turn/completed') flushText()
            const nativeItem = record(event.params.item)
            if (typeof nativeItem.id === 'string' && typeof nativeItem.type === 'string') {
                if (event.method === 'item/completed') liveText.delete(nativeItem.id)
                else if (event.method === 'item/started' && (nativeItem.type === 'agentMessage' || nativeItem.type === 'plan') &&
                    !liveText.has(nativeItem.id)) liveText.set(nativeItem.id, String(nativeItem.text ?? ''))
                const entry: NativeItemEntry = {
                    ...event.params,
                    observedAtMs: Date.now(),
                    item: nativeItem as NativeItemEntry['item'],
                    turnId: typeof event.params.turnId === 'string' ? event.params.turnId : undefined,
                }
                const revision = tailRevision.current
                const canInsert = liveInsertion(entry.turnId)
                setItems(current => {
                    const previous = current.find(value => value.item.id === entry.item.id)
                    if (!previous && !canInsert(current)) return current
                    if (entry.item.type !== 'reasoning') {
                        const incoming = { ...entry, itemStreamRevision: revision,
                            ...((entry.item.type === 'agentMessage' || entry.item.type === 'plan') &&
                                event.method === 'item/completed' ? { textStreamCompleted: true } : {}) }
                        return mergeNativeItems(current, [previous ? reconcileLiveItem(previous, incoming) : incoming], 'latest')
                    }
                    const completed = event.method === 'item/completed'
                    const incoming = { ...entry, reasoningStreamRevision: revision, reasoningStreamCompleted: completed }
                    const updated = previous ? reconcileNativeReasoning(previous, incoming) : incoming
                    return mergeNativeItems(current, [{ ...updated, reasoningStreamRevision: revision }], 'latest')
                })
            }
            if (event.method.includes('request') || event.method.includes('approval')) invalidate()
            else if (!event.method.startsWith('codex/event/') && !/delta$/i.test(event.method)) invalidate()
        }
        const connect = () => {
            void api.streamCodexNativeEvents(id, controller.signal, onEvent).catch(error => {
                if (!controller.signal.aborted) setError(String(error))
            }).finally(() => {
                if (controller.signal.aborted) return
                flushText()
                liveText.clear()
                setConnected(false)
                setRequests([])
                revalidateHistory = true
                if (browsingOlder.current) updateLiveTail(false)
                retry = setTimeout(connect, 2000)
            })
        }
        connect()
        return () => {
            alive.current = false
            continuedHistoryEdge.current = null
            historyGeneration.current += 1
            seekController.current?.abort()
            seekController.current = null
            historyPages.current.clear()
            boundaries.current.clear()
            olderRequest.current = null
            refreshing.current = null
            controller.abort()
            clearTimeout(retry)
            clearTimeout(refreshTimer)
            clearTimeout(textTimer)
        }
    }, [api, id, enabled, cacheKey, windowKey, restoreHistory, latest, refreshDetail, refreshActiveTurn, seekTurn, setItems, updateLiveTail])

    return { detail, contextUsage, items, historyDirection, cursor, newerCursor, loading, olderLoading, error, connected, historyResetRevision, requests, setRequests, hasNewer, includesLiveTail, older, newer, prefetch, seek, seekTurn, cancelOlder, canContinueHistoryEdge, browseHistory, latest, refreshDetail, applySettings, subscribeEvents }
}
