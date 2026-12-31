import { historyBudget, historyWeight, type HistoryBudget } from './history-budget'
import { recordHistoryMetric, type HistoryClass } from './history-metrics'
import { historyNetwork, transferredBytes } from './history-network'

export type HistoryDirection = 'older' | 'newer'
export const HISTORY_PREFETCH_MAX_PAGES = 4

export function historyPrefetchDepth(pages: number): number {
    // Leave room for the visible request. A speculative fill must never evict
    // a page the reader used. Recheck the allowance between pages of a fling.
    const space = Math.floor(historyBudget.availableForPrefetch / Math.max(128 * 1024, historyNetwork.pageBytes))
    return Math.min(HISTORY_PREFETCH_MAX_PAGES, historyNetwork.depth, space, pages)
}

/** One short-lived handoff from row selection to the normal cold read.
 * Never reuse the result for post-subscription reconciliation or retries. */
export class TailPrefetch<T> {
    private current?: {
        key: string
        controller: AbortController
        budget?: HistoryBudget
        result: Promise<T | undefined>
        expiry: ReturnType<typeof setTimeout>
    }

    start(key: string, load: (signal: AbortSignal) => Promise<T>): void {
        if (this.current?.key === key || !historyPrefetchDepth(1)) return
        this.clear()
        const controller = new AbortController()
        // Begin before navigation. A handshake can clear this slot in the
        // same turn, so never defer the network request to a later microtask.
        let request: Promise<T>
        try { request = load(controller.signal) } catch { return }
        recordHistoryMetric('tailStart', historyNetwork.group)
        const result = request.then(value => {
            if (this.current?.controller === controller) {
                const { bytes, budget } = historyWeight(value)
                this.current.budget = budget
                budget.retain(controller, bytes, () => this.clear(key), true)
            }
            return value
        }).catch(() => undefined)
        this.current = { key, controller, result, expiry: setTimeout(() => this.clear(key), 3000) }
    }

    take(key: string, signal?: AbortSignal): Promise<T | undefined> | undefined {
        const slot = this.current
        if (!slot || key !== slot.key) return undefined
        this.current = undefined
        clearTimeout(slot.expiry)
        slot.budget?.forget(slot.controller)
        recordHistoryMetric('tailTake', historyNetwork.group)
        if (!signal) return slot.result
        const abort = () => slot.controller.abort()
        signal.addEventListener('abort', abort, { once: true })
        return slot.result.finally(() => signal.removeEventListener('abort', abort))
    }

    clear(key?: string): void {
        const slot = this.current
        if (!slot || (key !== undefined && key !== slot.key)) return
        this.current = undefined
        clearTimeout(slot.expiry)
        slot.budget?.forget(slot.controller)
        recordHistoryMetric('tailDrop', historyNetwork.group)
        slot.controller.abort()
    }
}

/** Short-lived transport pages, separate from the rendered message window. */
export class HistoryPageCache<T> {
    private pages = new Map<string, {
        value: T
        items: number
        bytes: number
        pool: HistoryBudget
        expires: number
        predicted?: HistoryClass
        scope: string
    }>()
    private pending = new Map<string, {
        promise: Promise<T>
        controller: AbortController
        scope: string
        demanded: boolean
    }>()
    private active = 0
    private waiting: Array<() => void> = []

    constructor(private readonly budget: {
        items: number
        bytes: number
        ttlMs?: number
    }) {}

    private evict(key: string): void {
        const page = this.pages.get(key)
        if (page?.predicted) recordHistoryMetric('unused', page.predicted, undefined, transferredBytes(page.value))
        this.pages.delete(key)
    }

    private drop(key: string): void {
        const page = this.pages.get(key)
        if (page) page.pool.forget(page)
        this.evict(key)
    }

    clear(scope?: string): void {
        for (const [key, page] of this.pages) {
            if (scope === undefined || page.scope === scope) {
                this.drop(key)
            }
        }
        for (const [key, pending] of this.pending) {
            if (scope !== undefined && pending.scope !== scope) {
                continue
            }
            this.pending.delete(key)
            pending.controller.abort()
        }
    }

    async read(
        key: string,
        load: (signal: AbortSignal) => Promise<T>,
        size: (value: T) => number,
        retain: (value: T) => boolean = () => true,
        valid: (value: T) => boolean = () => true,
        scope = '',
        speculative = false
    ): Promise<T> {
        const started = performance.now()
        const group = historyNetwork.group
        const cached = this.pages.get(key)
        if (cached && cached.expires > Date.now() && valid(cached.value)) {
            if (!speculative) {
                this.pages.delete(key)
                this.pages.set(key, cached)
                cached.pool.touch(cached)
                recordHistoryMetric(cached.predicted ? 'prefetchHit' : 'hit', cached.predicted ?? group, 0, transferredBytes(cached.value))
                cached.predicted = undefined
                recordHistoryMetric('foreground', group, 0)
            }
            return cached.value
        }
        this.drop(key)
        const pending = this.pending.get(key)
        if (pending && !pending.controller.signal.aborted) {
            if (speculative) return pending.promise
            const joined = !pending.demanded
            pending.demanded = true
            historyNetwork.promote(pending.controller)
            const value = await pending.promise
            const wait = performance.now() - started
            recordHistoryMetric(joined ? 'prefetchJoin' : 'join', group, wait, transferredBytes(value))
            recordHistoryMetric('foreground', group, wait)
            return value
        }
        const controller = new AbortController()
        if (speculative && (this.active >= 2 || !historyNetwork.reserve(controller))) {
            recordHistoryMetric('busy', group)
            throw new Error('History prefetch busy')
        }
        if (speculative) recordHistoryMetric('prefetch', group)
        const request = this.run(load, controller.signal).then(value => {
            const duration = performance.now() - started
            recordHistoryMetric(speculative ? 'admitted' : 'miss', group, duration, transferredBytes(value))
            if (!speculative) recordHistoryMetric('foreground', group, duration)
            let kept = false
            const owner = this.pending.get(key)
            if (!controller.signal.aborted && owner?.promise === request && retain(value)) {
                const { bytes, budget: pool } = historyWeight(value)
                const items = size(value)
                if (items <= this.budget.items && bytes <= this.budget.bytes) {
                    const page = { value, items, bytes, pool, predicted: owner.demanded ? undefined : group, expires: Date.now() + (this.budget.ttlMs ?? 30_000), scope }
                    this.pages.set(key, page)
                    kept = true
                    pool.retain(page, bytes, () => this.evict(key), !owner.demanded)
                    this.trim(pool)
                }
            }
            if (!kept && speculative && !owner?.demanded) recordHistoryMetric('unused', group, undefined, transferredBytes(value))
            return value
        }, error => {
            if (controller.signal.aborted) {
                if (speculative) recordHistoryMetric('cancel', group, performance.now() - started)
            } else {
                recordHistoryMetric('failure', group)
            }
            throw error
        }).finally(() => {
            historyNetwork.release(controller)
            if (this.pending.get(key)?.promise === request) {
                this.pending.delete(key)
            }
        })
        this.pending.set(key, { promise: request, controller, scope, demanded: !speculative })
        return request
    }

    private async run(load: (signal: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T> {
        if (this.active >= 2) {
            await new Promise<void>((resolve, reject) => {
                const grant = () => {
                    signal.removeEventListener('abort', cancel)
                    resolve()
                }
                const cancel = () => {
                    this.waiting = this.waiting.filter(waiter => waiter !== grant)
                    reject(new Error('History page request invalidated'))
                }
                signal.addEventListener('abort', cancel, { once: true })
                this.waiting.push(grant)
            })
        } else {
            this.active += 1
        }
        try {
            if (signal.aborted) {
                throw new Error('History page request invalidated')
            }
            // Release the slot on cancellation even if a transport/mock does
            // not settle its aborted promise. Its later result has no owner.
            return await new Promise<T>((resolve, reject) => {
                const cancel = () => reject(new Error('History page request invalidated'))
                signal.addEventListener('abort', cancel, { once: true })
                try {
                    load(signal).then(value => {
                        signal.removeEventListener('abort', cancel)
                        resolve(value)
                    }, error => {
                        signal.removeEventListener('abort', cancel)
                        reject(error)
                    })
                } catch (error) {
                    signal.removeEventListener('abort', cancel)
                    reject(error)
                }
            })
        } finally {
            const next = this.waiting.shift()
            if (next) {
                next()
            } else {
                this.active -= 1
            }
        }
    }

    private trim(pool: HistoryBudget): void {
        let count = 0
        let items = 0
        let bytes = 0
        const now = Date.now()
        for (const [key, page] of this.pages) {
            if (page.expires <= now) {
                this.drop(key)
            } else if (page.pool === pool) {
                count++
                items += page.items
                bytes += page.bytes
            }
        }
        if (items <= this.budget.items && bytes <= this.budget.bytes && count <= 48) {
            return
        }
        // Reclaim a reserve at once, rather than evicting one page on every
        // alternating boundary read. Recently used pages stay at the MRU end.
        for (const [key, page] of this.pages) {
            if (page.pool !== pool) continue
            this.drop(key)
            count--
            items -= page.items
            bytes -= page.bytes
            if (items <= this.budget.items * 0.75 && bytes <= this.budget.bytes * 0.75 && count <= 36) {
                break
            }
        }
    }
}

/** A bounded look-ahead horizon, sampled only during reader-driven scrolling. */
export class HistoryScrollPrefetch {
    private previous: {
        top: number
        height: number
        viewport: number
        time: number
    } | null = null
    private speed = 0
    private direction: HistoryDirection | null = null
    private measuredLoad = 0
    private get responseTime(): number {
        return Math.max(this.measuredLoad, Math.min(2000, historyNetwork.pageMs))
    }
    private lastMovementAt = 0

    beginGesture(top: number, height: number, viewport: number, now: number): void {
        this.previous = { top, height, viewport, time: now }
        this.speed = 0
        this.direction = null
    }

    recordLoad(durationMs: number): void {
        recordHistoryMetric('boundary', historyNetwork.group, durationMs)
        // React quickly to a slow page, but do not let one cache hit erase the
        // lead time needed by the next network request.
        this.measuredLoad = Math.min(1500, Math.max(250, durationMs, this.measuredLoad * 0.9))
    }

    loadMargin(direction: HistoryDirection, viewport: number, now: number): number {
        if (direction !== this.direction || now - this.lastMovementAt > this.responseTime + 500) return 200
        return Math.max(200, Math.min(viewport * 2, this.speed * (this.responseTime + 150)))
    }

    sample(top: number, height: number, viewport: number, now: number): {
        direction: HistoryDirection
        pages: number
    } | null {
        const previous = this.previous
        this.previous = { top, height, viewport, time: now }
        // Prepends and row remeasurement change scrollTop to preserve the
        // reader's anchor. Rebase without treating that correction as a fling.
        if (previous && (height !== previous.height || viewport !== previous.viewport)) return null
        if (!previous || now <= previous.time || now - previous.time > 400) {
            this.speed = 0
            this.direction = null
            return null
        }
        if (Math.abs(top - previous.top) < 2) {
            return null
        }
        const delta = top - previous.top
        const direction = delta < 0 ? 'older' : 'newer'
        const speed = Math.abs(delta) / Math.max(16, now - previous.time)
        const sustained = direction === this.direction
        this.speed = sustained ? this.speed * 0.4 + speed * 0.6 : speed
        this.direction = direction
        this.lastMovementAt = now
        // On a transfer-bound link wait for sustained intent or a nearby
        // boundary. A single distant flick frequently reverses direction.
        const horizon = Math.min(viewport * 6, Math.max(viewport, this.speed * (this.responseTime * 2 + 300)))
        const distance = direction === 'older' ? top : height - top - viewport
        const pages = Math.min(HISTORY_PREFETCH_MAX_PAGES, Math.max(1, Math.ceil(this.speed * this.responseTime / Math.max(1, viewport))))
        if (historyNetwork.depth === 1 && historyNetwork.group !== 'unknown' && distance > viewport &&
            (!sustained || distance > viewport * 2)) return null
        return distance <= horizon ? { direction, pages } : null
    }
}
