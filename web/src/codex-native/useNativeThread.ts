import { startTransition, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ApiClient } from '@/api/client'
import { subscribeNativeStream } from '@/api/nativeEventStream'
import type { NativeEvent, NativeItemEntry, NativePage, NativeRecord, NativeRequest, NativeTurnContextPage } from './types'
import { mergeNativeItems, nativeItemFinished, nativeState, record } from './presentation'
import { clearConversationReadingPosition, getConversationReadingPosition } from '@/lib/conversation-reading-position'
import { recordHistoryMetric } from '@/lib/history-metrics'
import { historyNetwork } from '@/lib/history-network'
import { historyPrefetchDepth, HistoryPageCache, type HistoryDirection } from '@/lib/history-page-cache'
import { codexContextUsage, type ContextUsage } from '@/lib/contextUsage'
import { nativeReasoningParts } from './nativeReasoning'
import { completeTurnReplies, prependHistory, reconcileLiveItem, reconcileWindow, withLiveText } from './nativeItemWindow'

import { clearNativeWindow, nativeWindowKey, readNativeWindow, storeNativeWindow, takeNativeTail } from './nativeHistoryCache'
type NativeWindow = { items: NativeItemEntry[]; historyDirection?: HistoryDirection }
const TEXT_STALL_MS = 3000
const REFRESH_DELAY_MS = 750

function inProgressTurnId(value: unknown): string | undefined {
    const turn = record(value)
    return turn.status === 'inProgress' && typeof turn.id === 'string' ? turn.id : undefined
}

export function useNativeThread(api: ApiClient, id: string, enabled = true, cacheKey?: string, preserveHistory = false, catalogThinking?: boolean, initialStatusKnown = catalogThinking !== undefined) {
    const windowKey = cacheKey && nativeWindowKey(api, cacheKey)
    const [cached] = useState(() => readNativeWindow(windowKey))
    const restoreHistory = useRef(preserveHistory).current
    const [detail, setDetail] = useState<NativeRecord>({})
    const threadActive = ['active', 'running'].includes(nativeState(record(detail.thread).status))
    const working = threadActive || record(detail.activeTurn).status === 'inProgress'
    const catalogMismatch = catalogThinking !== undefined && catalogThinking !== working
    const needsStatusCheck = useRef(false)
    needsStatusCheck.current = threadActive || catalogMismatch
    const detailRevision = useRef(0)
    const settingsRevision = useRef(0)
    const statusRevision = useRef(0)
    const activeTurnRevision = useRef(0)
    const activeLiveTurn = useRef<string | undefined>(undefined)
    const [contextUsage, setContextUsage] = useState<ContextUsage | null>(cached?.contextUsage ?? null)
    const [{ items, historyDirection }, setWindow] = useState<NativeWindow>(() => {
        if (cacheKey && preserveHistory && !cached) clearConversationReadingPosition(cacheKey)
        return { items: cached?.items ?? [] }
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
    const flushPendingText = useRef<(() => void) | null>(null)
    const followUp = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
    // The current page can be replaced by a seek or evicted while reading
    // history. Keep contiguous text from this subscription outside that page.
    const liveText = useRef(new Map<string, NativeItemEntry>())
    const [cursor, setCursor] = useState<string | null>(cached?.cursor ?? null)
    const [newerCursor, setNewerCursor] = useState<string | null>(cached?.newerCursor ?? null)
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
    const [hasNewer, setHasNewer] = useState(Boolean(cached && preserveHistory && (cached.hasNewer ?? true)))
    const browsingOlder = useRef(Boolean(cached && preserveHistory))
    const [includesLiveTail, setIncludesLiveTail] = useState(!browsingOlder.current || cached?.hasNewer === false)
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
    const refreshing = useRef<{ reset: boolean; controller: AbortController } | null>(null)
    const refreshQueued = useRef(false)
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
    const readPage = useCallback(async (direction: HistoryDirection, pageCursor: string, speculative = false) => {
        const generation = historyGeneration.current
        const version = tailRevision.current
        const page = await historyPages.current.read(JSON.stringify([api.getConversationCacheScope?.().key, id, direction, pageCursor, 50]),
            signal => api.getCodexNativeItems(id, pageCursor, direction === 'older' ? 'desc' : 'asc', signal, 'preview').then(page => {
                pageTailVersions.current.set(page, version)
                return page
            }),
            page => page.data.length,
            () => true,
            // Completed neighbor pages remain reusable while new live items
            // invalidate only cached responses that reached the moving end.
            page => direction === 'older' || page.nextCursor !== null || pageTailVersions.current.get(page) === tailRevision.current,
            '', speculative)
        if (generation === historyGeneration.current) rememberPage(page, direction)
        return page
    }, [api, id, rememberPage])
    const prefetchFrom = useCallback(async (direction: HistoryDirection, start: string | null, pages = 1) => {
        const generation = historyGeneration.current
        let next = start
        try {
            for (let count = 0; next && count < historyPrefetchDepth(pages); count++) {
                const requested = next
                const page = await readPage(direction, requested, true)
                if (!alive.current || generation !== historyGeneration.current || page.nextCursor === requested) break
                next = page.nextCursor
            }
        } catch { /* Speculation must not change the reader's loading/error state. */ }
    }, [readPage])
    const prefetch = useCallback((direction: HistoryDirection, pages = 1) => prefetchFrom(direction, direction === 'older' ? cursor : newerCursor, pages), [cursor, newerCursor, prefetchFrom])
    // Freeze only the committed window on departure. Don't rescan or clone
    // hundreds of rows on every streamed delta.
    const committed = useRef({ items, cursor, newerCursor, hasNewer, contextUsage })
    useLayoutEffect(() => {
        committed.current = { items, cursor, newerCursor, hasNewer, contextUsage }
    })
    useLayoutEffect(() => {
        if (!windowKey) return
        return () => {
            const snapshot = committed.current
            const saved = snapshot.items.slice(-300).map(entry =>
                entry.itemStreamRevision === undefined ? entry :
                    { ...entry, itemStreamRevision: nativeItemFinished(entry) ? undefined : 0 })
            storeNativeWindow(windowKey, {
                ...snapshot, items: saved, browsingOlder: browsingOlder.current, savedAt: Date.now()
            }, Boolean(cached))
        }
    }, [windowKey, cached])
    const applySettings = useCallback((settings: NativeRecord) => {
        // This is a confirmed daemon response, also used when SSE is reconnecting.
        settingsRevision.current += 1
        setDetail(current => ({ ...current, threadSettings: settings }))
    }, [])

    // Heartbeats only prove that the transport is alive. If text stops
    // without a completion, check that item once after the last live batch.
    const tail = includesLiveTail && connected ? items.at(-1) : undefined
    const stalledId = tail && !nativeItemFinished(tail) &&
        (tail.item.type === 'agentMessage' || tail.item.type === 'plan') ? tail.item.id : undefined
    const stalledTurn = tail?.turnId
    const stalledRevision = tail?.itemStreamRevision
    useEffect(() => {
        if (!stalledId || !stalledTurn || stalledRevision === undefined) return
        let controller: AbortController | undefined
        const timer = setTimeout(async () => {
            controller = new AbortController()
            try {
                const { entry } = await api.getCodexNativeItem(id, stalledTurn, stalledId, controller.signal)
                if (controller.signal.aborted || entry.turnId !== stalledTurn || entry.item.id !== stalledId) return
                setItems(current => {
                    const last = current.at(-1)
                    if (!last || last.item.id !== stalledId || last.turnId !== stalledTurn ||
                        last.itemStreamRevision !== stalledRevision || nativeItemFinished(last)) return current
                    if (!nativeItemFinished(entry) && last.item.text === entry.item.text) return current
                    return [...current.slice(0, -1), reconcileLiveItem(last, entry)]
                })
            } catch { /* The daemon may not expose an unsaved item yet. */ }
        }, TEXT_STALL_MS)
        return () => {
            clearTimeout(timer)
            controller?.abort()
        }
    }, [api, id, setItems, stalledId, stalledTurn, stalledRevision])

    const refreshDetail = useCallback(async (signal?: AbortSignal) => {
        const revision = settingsRevision.current
        const status = statusRevision.current
        const request = ++detailRevision.current
        const turnRevision = activeTurnRevision.current
        const response = await api.getCodexNativeThread(id, signal)
        if (signal?.aborted) return
        if (alive.current && request === detailRevision.current) setDetail(current => ({ ...current, ...response,
            ...(turnRevision !== activeTurnRevision.current ? { activeTurn: current.activeTurn } : {}),
            ...(status !== statusRevision.current && current.thread && response.thread
                ? { thread: { ...record(response.thread), status: record(current.thread).status } } : {}),
            ...(revision !== settingsRevision.current ? { threadSettings: current.threadSettings } : {}) }))
    }, [api, id])

    const refreshActiveTurn = useCallback(async (signal?: AbortSignal) => {
        const revision = ++activeTurnRevision.current
        const response = await api.getCodexNativeActiveTurn(id, signal)
        if (!signal?.aborted && alive.current && revision === activeTurnRevision.current) {
            const before = activeLiveTurn.current
            activeLiveTurn.current = inProgressTurnId(response.activeTurn)
            setDetail(current => ({ ...current, activeTurn: response.activeTurn, interruptedTurnId: response.interruptedTurnId }))
            return before !== activeLiveTurn.current
        }
        return false
    }, [api, id])

    const latest = useCallback(async function readLatest(reset = false, onFailure?: () => void, opening = false): Promise<void> {
        if (refreshing.current && !reset) {
            refreshQueued.current = true
            return
        }
        refreshQueued.current = false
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
        refreshing.current?.controller.abort()
        const request = { reset, controller: new AbortController() }
        refreshing.current = request
        const isCurrent = () => alive.current && generation === historyGeneration.current && refreshing.current === request
        try {
            const pending = opening && windowKey ? takeNativeTail(windowKey, request.controller.signal) : undefined
            const warm = pending && await pending
            if (!isCurrent()) return
            const page = warm ?? await api.getCodexNativeItems(id, undefined, 'desc', request.controller.signal, 'preview')
            if (!isCurrent()) return
            // A snapshot may already include deltas waiting for the next batch.
            // Apply those first so they aren't appended twice after the read.
            flushPendingText.current?.()
            if (latestTailId.current !== page.data[0]?.item.id) tailRevision.current += 1
            latestTailId.current = page.data[0]?.item.id
            rememberPage(page, 'older')
            const activeTurnId = activeLiveTurn.current
            const live = [...liveText.current.values()]
            const applyLatest = () => setWindow(({ items: current }) => {
                const incoming = [...page.data].reverse()
                const incomingIds = new Set(incoming.map(entry => entry.item.id))
                // A long active turn can span many pages. Items before the last
                // shared ID have scrolled out of history, even if they came via SSE.
                const overlap = current.findLastIndex(entry => incomingIds.has(entry.item.id))
                const coversEnd = overlap >= 0 && current[overlap].item.id === incoming.at(-1)?.item.id
                const streamed = current.filter((entry, index) => {
                    const version = entry.itemStreamRevision
                    if (version === undefined || index <= overlap) return false
                    if (version > revision) return true
                    // Returning to latest resets cursors, but the daemon may
                    // still be saving the answer following the last known item.
                    if (coversEnd) return true
                    if ((reset || (overlap < 0 && page.nextCursor)) && nativeItemFinished(entry)) return false
                    return !incoming.length ||
                        (activeTurnId !== undefined && entry.turnId === activeTurnId)
                })
                const items = mergeNativeItems(reconcileWindow(current, incoming), streamed, 'latest')
                return { items: withLiveText(items, live) }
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
                // A background read can extend a retained live process. Ordinary
                // newer history still arrives through the explicit forward cursor.
                const retained = current.at(-1)
                const retainedTurn = retained?.turnId
                const canExtend = liveTailIncluded.current && overlap >= 0 && !olderRequest.current &&
                    (retainedTurn === activeTurnId || retained?.itemStreamRevision !== undefined) &&
                    retainedTurn !== undefined && incoming.slice(overlap + 1).every(entry => entry.turnId === retainedTurn)
                if (!olderRequest.current && incomingEnd !== undefined) {
                    updateLiveTail(coversEnd || canExtend)
                    setHasNewer(!coversEnd && !canExtend)
                }
                const updates = new Map(incoming.map(entry => [entry.item.id, entry]))
                setItems(previous => {
                    let changed = false
                    const updated = previous.map(entry => {
                        const read = updates.get(entry.item.id)
                        if (!read) return entry
                        if ((entry.itemStreamRevision ?? 0) > revision &&
                            !['agentMessage', 'plan', 'reasoning'].includes(entry.item.type)) return entry
                        changed = true
                        return reconcileLiveItem(entry, read)
                    })
                    let result = changed ? updated : previous
                    if (canExtend) {
                        const end = incoming.findIndex(entry => entry.item.id === previous.at(-1)?.item.id)
                        if (end >= 0 && end < incoming.length - 1)
                            result = mergeNativeItems(result, incoming.slice(end + 1), 'latest')
                    }
                    return coversEnd || canExtend ? withLiveText(result, live) : result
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
            if (isCurrent()) {
                setError(String(error))
                if (!refreshQueued.current) onFailure?.()
            }
        } finally {
            if (isCurrent()) {
                refreshing.current = null
                setLoading(false)
                // An invalidation while this request was pending can be the last
                // event of a turn. Coalesce it, but don't lose the final read.
                if (refreshQueued.current) void readLatest()
            }
        }
    }, [api, id, windowKey, rememberPage, setItems, updateLiveTail])

    const readHistory = useCallback(async (direction: 'older' | 'newer', beforeApply?: (entries: NativeItemEntry[]) => boolean) => {
        const initialCursor = direction === 'older' ? cursor : newerCursor
        if (!initialCursor || olderRequest.current || refreshing.current?.reset) return null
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
            flushPendingText.current?.()
            // The daemon can advance through pages with no renderable rows.
            // A retained projection is then behind this raw history edge.
            continuedHistoryEdge.current = pageCursor && pageCursor !== initialCursor ? direction : null
            const hasMore = Boolean(pageCursor) || (direction === 'newer' && lastPage !== null && pageTailVersions.current.get(lastPage) !== tailRevision.current)
            const live = !hasMore && direction === 'newer' ? [...liveText.current.values()] : []
            setWindow(current => ({
                items: direction === 'older'
                    ? prependHistory(current.items, nextItems, currentItems.at(-1)?.item.id)
                    : withLiveText(reconcileWindow(current.items, nextItems), live),
                historyDirection: direction,
            }))
            const firstBoundary = boundaries.current.get(nextItems[0]?.item.id)
            const lastId = nextItems.at(-1)?.item.id
            const lastBoundary = lastId ? boundaries.current.get(lastId) : undefined
            if (direction === 'older') {
                setCursor(pageCursor)
                const previousEnd = currentItems.at(-1)?.item.id
                if (previousEnd && !nextItems.some(entry => entry.item.id === previousEnd)) {
                    updateLiveTail(false)
                    const forward = lastBoundary?.newer === undefined ? oppositeCursor : lastBoundary.newer
                    setNewerCursor(forward)
                    setHasNewer(Boolean(forward))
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
        refreshing.current?.controller.abort()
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
            flushPendingText.current?.()
            const live = page.backwardsCursor === null ? [...liveText.current.values()] : []
            setWindow(current => ({ items: withLiveText(reconcileWindow(current.items, entries), live) }))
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
        seekFrom(signal => api.getCodexNativeItems(id, pageCursor ?? undefined, 'desc', signal, 'preview'), accepts)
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
        refreshing.current?.controller.abort()
        refreshing.current = null
        setOlderLoading(false)
        setLoading(false)
    }, [])
    // Viewport setup and the first settled frame both announce tail mode.
    // Only an actual transition back from history needs to replace the page.
    const followTail = useCallback(() => {
        if (browsingOlder.current) void latest(true)
    }, [latest])
    const browseHistory = useCallback(() => { browsingOlder.current = true }, [])
    // Coalesce each independent read. A blocked active-turn RPC must not hold
    // up thread metadata or history, and an event during a read needs one rerun.
    const statusReads = useRef(new Map<typeof refreshDetail | typeof refreshActiveTurn, { controller: AbortController; again: boolean }>())
    const cancelStatus = useCallback(() => {
        for (const read of statusReads.current.values()) read.controller.abort()
        statusReads.current.clear()
    }, [])
    const refreshStatus = useCallback((probe?: () => void, onFailure?: () => void) => {
        const pending = statusReads.current
        for (const read of probe ? [refreshActiveTurn] : [refreshDetail, refreshActiveTurn]) {
            const running = pending.get(read)
            if (running) {
                if (!probe) running.again = true
                continue
            }
            const request = { controller: new AbortController(), again: false }
            const { signal } = request.controller
            pending.set(read, request)
            void (async () => {
                do {
                    request.again = false
                    try {
                        const changed = await read(signal)
                        if (changed && !signal.aborted) probe?.()
                    } catch (error) {
                        if (!probe && !signal.aborted && !request.again) {
                            setError(String(error))
                            onFailure?.()
                        }
                    }
                } while (!signal.aborted && request.again)
                if (pending.get(read) === request) pending.delete(read)
            })()
        }
    }, [refreshDetail, refreshActiveTurn])
    // The catalog and thread streams reconnect independently. A disagreement
    // is a reason to verify the open thread, never a steerable turn identity.
    useEffect(() => {
        if (!enabled || !connected || !catalogMismatch) return
        const timer = setTimeout(() => {
            refreshStatus()
            void latest()
        }, REFRESH_DELAY_MS * 2)
        return () => clearTimeout(timer)
    }, [enabled, connected, catalogMismatch, refreshStatus, latest])

    const refreshAfterSend = useCallback(() => {
        if (!alive.current) return Promise.resolve()
        // Queue admission can precede the turn start. Check once more if
        // neither boundary arrives on the event stream.
        refreshStatus()
        clearTimeout(followUp.current)
        followUp.current = setTimeout(() => {
            refreshStatus()
            void latest()
        }, 2000)
        return latest()
    }, [latest, refreshStatus])

    // The initial session detail or catalog row covers the indicator during
    // attach, but never supplies a turn ID. Don't reconnect on later changes.
    const hasInitialStatus = useRef(initialStatusKnown).current
    useEffect(() => {
        if (!enabled) { setLoading(false); return }
        alive.current = true
        const hasWindow = Boolean(cached)
        recordHistoryMetric(hasWindow ? 'windowHit' : 'windowMiss', historyNetwork.group)
        let waitingForReady = hasWindow || hasInitialStatus
        // A cold view still needs history immediately. With a visible window,
        // prefer a single snapshot taken after the stream starts covering gaps.
        if (!waitingForReady) refreshStatus()
        if (!hasWindow) void latest(true, undefined, true)
        const initialGeneration = historyGeneration.current
        const refreshWindow = () => {
            // A seek or manual refresh during attach now owns the window.
            if (historyGeneration.current !== initialGeneration) return invalidate(REFRESH_DELAY_MS, false)
            void latest(!browsingOlder.current, () => invalidate(REFRESH_DELAY_MS, false))
        }
        const fallback = waitingForReady ? setTimeout(() => {
            waitingForReady = false
            refreshStatus()
            if (hasWindow) refreshWindow()
        }, Math.min(1200, Math.max(500, historyNetwork.pageMs))) : undefined
        const controller = new AbortController()
        let refreshTimer: ReturnType<typeof setTimeout> | undefined
        let textFrame: number | undefined
        let streamReady = false
        let lastRefresh = -Infinity
        const streams = liveText.current
        let revalidateHistory = Boolean(cached && restoreHistory)
        let settingsAtConnect = settingsRevision.current
        const clearHistory = () => {
            streams.clear()
            continuedHistoryEdge.current = null
            // Rollback and unmount can occur in the same batch, before the
            // empty window commits. Never restore the discarded snapshot.
            committed.current = { items: [], cursor: null, newerCursor: null, hasNewer: false, contextUsage: null }
            if (windowKey) clearNativeWindow(windowKey)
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
            // Replace the window and its cursors together. A transient outage
            // must not erase the only visible copy of an in-progress answer.
            flushPendingText.current?.()
            setCursor(null)
            setNewerCursor(null)
            setHasNewer(false)
            // Retry a failed recovery once. Successful recovery needs no
            // second read unless a later event invalidates the new window.
            await latest(true, () => invalidate())
        }
        let needsStatus = false
        const cancelRefresh = () => {
            clearTimeout(refreshTimer)
            refreshTimer = undefined
            needsStatus = false
        }
        const invalidate = (delay = REFRESH_DELAY_MS, status = true) => {
            // Replayed starts precede ready. The gap read will cover them.
            if (revalidateHistory || (waitingForReady && hasWindow)) return
            needsStatus ||= status
            if (refreshTimer !== undefined) return
            refreshTimer = setTimeout(() => {
                refreshTimer = undefined
                lastRefresh = Date.now()
                if (needsStatus) refreshStatus()
                needsStatus = false
                void latest()
            }, delay)
        }
        const resume = () => {
            flushPendingText.current?.()
            if (!streamReady || refreshing.current || seekController.current || Date.now() - lastRefresh < REFRESH_DELAY_MS) return
            invalidate(50)
        }
        const liveInsertion = (turnId: unknown) => {
            const following = !browsingOlder.current
            const attached = liveTailIncluded.current && !seekController.current &&
                typeof turnId === 'string' && activeLiveTurn.current === turnId
            return (items: NativeItemEntry[]) => following || (attached && items.at(-1)?.turnId === turnId)
        }
        const flushText = () => {
            if (textFrame === undefined) return
            cancelAnimationFrame(textFrame)
            textFrame = undefined
            if (!streams.size || (browsingOlder.current && !liveTailIncluded.current)) return
            const live = [...streams.values()]
            setWindow(window => ({ ...window, items: withLiveText(window.items, live) }))
        }
        flushPendingText.current = flushText
        let lastProgress = Date.now()
        const onEvent = (event: NativeEvent) => {
            if (!alive.current || controller.signal.aborted) return
            for (const listener of eventListeners.current) listener(event)
            if (event.method.startsWith('item/') || event.method === 'turn/started' || event.method === 'turn/completed') tailRevision.current += 1
            if (event.method === 'hapi/heartbeat') {
                if (event.params.progress === true) lastProgress = Date.now()
                // The Hub heartbeat may survive a silent daemon subscription.
                if (streamReady && document.visibilityState === 'visible' && Date.now() - lastProgress >= 15_000) {
                    if (activeLiveTurn.current) refreshStatus(() => invalidate())
                    // A failed metadata read can leave an active status after
                    // the turn ID has already cleared. Retry on a quiet beat.
                    else if (needsStatusCheck.current) refreshStatus()
                }
                return
            }
            if (event.method === 'hapi/disconnected' ||
                event.method === 'thread/goal/updated' || event.method === 'thread/goal/cleared') return
            lastProgress = Date.now()
            if (event.method === 'turn/started' || event.method === 'turn/completed') clearTimeout(followUp.current)
            if (event.method === 'thread/rolledBack' || event.method === 'thread/reverted') {
                activeTurnRevision.current += 1
                setDetail(current => ({ ...current, interruptedTurnId: undefined }))
                clearHistory()
                invalidate()
                return
            }
            if (event.method === 'hapi/ready') {
                setConnected(true)
                setError('')
                const usage = codexContextUsage(event.params.tokenUsage)
                if (usage) setContextUsage(usage)
                // The Hub may reuse an older attach response. Only use it to
                // seed missing fields, never to rewind newer events or reads.
                const settings = event.params.threadSettings
                const acceptSettings = settings != null && settingsRevision.current === settingsAtConnect
                if (acceptSettings) settingsRevision.current += 1
                if (event.params.thread || acceptSettings) setDetail(current => ({
                    ...event.params, ...current,
                    ...(acceptSettings ? { threadSettings: settings } : {}),
                }))
                if (Array.isArray(event.params.requests)) setRequests((event.params.requests as NativeRequest[]).map(request => ({ ...request, receivedAt: Date.now() })))
                if (streamReady) return
                streamReady = true
                clearTimeout(fallback)
                const deferred = waitingForReady
                waitingForReady = false
                if (deferred || revalidateHistory) {
                    cancelRefresh()
                    lastRefresh = Date.now()
                    refreshStatus(undefined, () => invalidate())
                }
                if (revalidateHistory) {
                    revalidateHistory = false
                    void readAfterGap()
                } else if (deferred && hasWindow) {
                    refreshWindow()
                } else {
                    // Only reads issued before attach can have missed events.
                    invalidate(REFRESH_DELAY_MS, !deferred)
                }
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
                const idle = ['idle', 'notLoaded'].includes(nativeState(event.params.status))
                if (idle) {
                    flushText()
                    activeTurnRevision.current += 1
                    activeLiveTurn.current = undefined
                }
                setDetail(current => ({ ...current, interruptedTurnId: undefined, ...(idle ? { activeTurn: null } : {}),
                    thread: { ...record(current.thread), status: event.params.status } }))
                invalidate()
                return
            }
            // Flush against the turn that owned the pending text. Once a turn
            // closes, a reader in history mode can no longer insert its tail.
            if (event.method === 'turn/started' || event.method === 'turn/completed' ||
                event.method === 'item/started' || event.method === 'item/completed') flushText()
            if (event.method === 'turn/started') {
                streams.clear()
                statusRevision.current += 1
                activeTurnRevision.current += 1
                activeLiveTurn.current = inProgressTurnId(event.params.turn)
                setDetail(current => ({ ...current, interruptedTurnId: undefined, activeTurn: event.params.turn, thread: { ...record(current.thread), status: { type: 'active' } } }))
            }
            if (event.method === 'turn/completed') {
                statusRevision.current += 1
                activeTurnRevision.current += 1
                const turn = record(event.params.turn)
                const turnId = turn.id
                // Codex can include the complete reply in the turn summary
                // before history catches up. Commit it together with idle.
                if (typeof turnId === 'string' && Array.isArray(turn.items) &&
                    (!activeLiveTurn.current || activeLiveTurn.current === turnId)) {
                    const attached = liveTailIncluded.current && !seekController.current
                    const revision = tailRevision.current
                    const following = !browsingOlder.current
                    const summary = turn.items
                    setWindow(window => {
                        const items = completeTurnReplies(window.items, turnId, summary, revision,
                            following || (attached && window.items.at(-1)?.turnId === turnId))
                        return items === window.items ? window : { ...window, items }
                    })
                }
                for (const [key, stream] of streams) {
                    if (!turnId || stream.turnId === turnId) streams.delete(key)
                }
                if (!turnId || turnId === activeLiveTurn.current) activeLiveTurn.current = undefined
                setDetail(current => {
                    const activeId = record(current.activeTurn).id
                    if (activeId && turnId && turnId !== activeId) return current
                    return { ...current, interruptedTurnId: undefined, activeTurn: null, thread: { ...record(current.thread), status: { type: 'idle' } } }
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
                    if (previous && (previous.item.type !== 'reasoning' || nativeItemFinished(previous))) return current
                    const summary = nativeReasoningParts(previous?.item.summary)
                    const prior = summary[summaryIndex]
                    if (partAdded && prior !== undefined) return current
                    summary[summaryIndex] = (prior ?? '') + (partAdded ? '' : text)
                    return mergeNativeItems(current, [{
                        observedAtMs, ...previous, turnId, itemStreamRevision: revision,
                        item: { ...previous?.item, id: itemId, type: 'reasoning', summary },
                    }], 'latest')
                })
                return
            }
            if (event.method === 'item/agentMessage/delta' || event.method === 'item/plan/delta') {
                const { itemId, turnId, delta } = event.params
                if (typeof itemId === 'string' && typeof turnId === 'string' && typeof delta === 'string' && delta) {
                    // There is no offset in a Codex delta. Without a start or
                    // Hub replay, only item/completed can supply a safe answer.
                    const stream = streams.get(itemId)
                    if (!stream || stream.turnId !== turnId) return
                    streams.set(itemId, { ...stream, itemStreamRevision: tailRevision.current,
                        item: { ...stream.item, text: (stream.item.text ?? '') + delta } })
                    // The Hub already batches adjacent deltas. Publish them
                    // on the next paint without a second fixed delay.
                    textFrame ??= requestAnimationFrame(flushText)
                }
                return
            }
            const nativeItem = record(event.params.item)
            if (typeof nativeItem.id === 'string' && typeof nativeItem.type === 'string') {
                const observedAtMs = Date.now()
                const entry: NativeItemEntry = {
                    ...event.params,
                    observedAtMs,
                    ...(event.method === 'item/completed' ? { observedCompletedAtMs: observedAtMs } : {}),
                    item: nativeItem as NativeItemEntry['item'],
                    turnId: typeof event.params.turnId === 'string' ? event.params.turnId : undefined,
                }
                const revision = tailRevision.current
                if (event.method === 'item/started' && (nativeItem.type === 'agentMessage' || nativeItem.type === 'plan')) {
                    streams.set(nativeItem.id, { ...entry, itemStreamRevision: revision })
                }
                if (event.method === 'item/completed') streams.delete(nativeItem.id)
                const canInsert = liveInsertion(entry.turnId)
                setItems(current => {
                    const previous = current.find(value => value.item.id === entry.item.id)
                    if (!previous && !canInsert(current)) return current
                    const incoming = { ...entry, itemStreamRevision: revision, itemStreamCompleted: event.method === 'item/completed' }
                    return mergeNativeItems(current, [previous ? reconcileLiveItem(previous, incoming) : incoming], 'latest')
                })
            }
            // Items within a known active turn change history, not the turn
            // identity. A boundary in the same batch still upgrades the read.
            if (event.method.includes('request') || event.method.includes('approval')) invalidate()
            else if (!event.method.startsWith('codex/event/') && !/delta$/i.test(event.method)) {
                const knownTurn = event.method.startsWith('item/') && activeLiveTurn.current && event.params.turnId === activeLiveTurn.current
                invalidate(REFRESH_DELAY_MS, !knownTurn)
            }
        }
        const unsubscribe = subscribeNativeStream({
            ready: 'hapi/ready',
            open: (signal, emit) => {
                streams.clear()
                settingsAtConnect = settingsRevision.current
                return api.streamCodexNativeEvents(id, signal, emit)
            },
            onEvent,
            onResume: resume,
            onDisconnect: error => {
                if (error) setError(String(error))
                flushText()
                // A read issued during the gap can run ahead of the new
                // subscription. Revalidate on ready instead.
                cancelRefresh()
                cancelStatus()
                clearTimeout(followUp.current)
                streamReady = false
                refreshQueued.current = false
                setConnected(false)
                setRequests([])
                revalidateHistory = true
                if (browsingOlder.current) updateLiveTail(false)
            }
        })
        return () => {
            alive.current = false
            clearTimeout(fallback)
            detailRevision.current += 1
            activeTurnRevision.current += 1
            flushPendingText.current = null
            clearTimeout(followUp.current)
            unsubscribe()
            cancelStatus()
            streams.clear()
            continuedHistoryEdge.current = null
            historyGeneration.current += 1
            seekController.current?.abort()
            seekController.current = null
            historyPages.current.clear()
            boundaries.current.clear()
            olderRequest.current = null
            refreshing.current?.controller.abort()
            refreshing.current = null
            controller.abort()
            cancelRefresh()
            if (textFrame !== undefined) cancelAnimationFrame(textFrame)
        }
    }, [api, id, enabled, cacheKey, windowKey, restoreHistory, hasInitialStatus, latest, refreshStatus, cancelStatus, seekTurn, setItems, updateLiveTail])

    const cachedTailFirstFrame = Boolean(cached && !cached.browsingOlder && !cached.hasNewer && !restoreHistory)
    return { detail, cachedTailFirstFrame, contextUsage, items, historyDirection, cursor, newerCursor, loading, olderLoading, error, connected, historyResetRevision, requests, setRequests, hasNewer, includesLiveTail, older, newer, prefetch, seek, seekTurn, cancelOlder, canContinueHistoryEdge, browseHistory, followTail, latest, refreshAfterSend, refreshDetail, refreshActiveTurn, applySettings, subscribeEvents }
}
