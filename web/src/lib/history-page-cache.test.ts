import { describe, expect, it, vi } from 'vitest'
import { HistoryBudget, historyBudget, historyWeight } from './history-budget'
import { HistoryNetwork } from './history-network'
import { HistoryPageCache, HistoryScrollPrefetch, TailPrefetch } from './history-page-cache'

it('protects revisited windows from a scan and never evicts a user read for speculation', () => {
    const budget = new HistoryBudget(100)
    const hot = {}
    const evicted = vi.fn()
    budget.retain(hot, 60, evicted)
    budget.touch(hot)
    for (let i = 0; i < 6; i++) budget.retain({}, 30, () => {})
    const discarded = vi.fn()
    budget.retain({}, 20, discarded, true)
    expect(discarded).toHaveBeenCalledOnce()
    expect(evicted).not.toHaveBeenCalled()
    budget.forget(hot)
    expect(budget.availableForPrefetch).toBe(70)
})

it('adapts lookahead to measured transfer time and backs off on failure', () => {
    const network = new HistoryNetwork()
    network.observe(50, 60)
    expect(network.depth).toBeGreaterThan(1)
    for (let i = 0; i < 5; i++) network.observe(250, 1600)
    expect(network.depth).toBe(1)
    network.failure()
    expect(network.depth).toBe(0)
})

it('separates the cost of a wrong prediction from time to readiness', async () => {
    const distant = new HistoryNetwork()
    const narrow = new HistoryNetwork()
    distant.observe(525, 25, 128 * 1024)
    narrow.observe(25, 525, 128 * 1024)
    expect(distant.pageMs).toBe(narrow.pageMs)
    expect(distant.depth).toBeGreaterThan(narrow.depth)
    const prediction = new AbortController()
    expect(narrow.reserve(prediction)).toBe(true)
    await narrow.track(undefined, async () => {})
    expect(prediction.signal.aborted).toBe(true)
    narrow.release(prediction)
    const adopted = new AbortController()
    expect(narrow.reserve(adopted)).toBe(true)
    narrow.promote(adopted)
    await narrow.track(undefined, async () => {})
    expect(adopted.signal.aborted).toBe(false)
    expect(narrow.reserve(new AbortController())).toBe(false)
})

it('hands a selected tail to one cold read only, never to another session or recovery', async () => {
    const handoff = new TailPrefetch<number[]>()
    const load = vi.fn(async () => [1])
    handoff.start('a', load)
    handoff.start('a', load)
    expect(handoff.take('b')).toBeUndefined()
    expect(await handoff.take('a')).toEqual([1])
    expect(handoff.take('a')).toBeUndefined()
    expect(load).toHaveBeenCalledOnce()
})

describe('neighboring history pages', () => {
    it('isolates raw media from ordinary page pressure and releases both pools', async () => {
        const image = { url: 'data:image/png;base64,' + 'A'.repeat(8192) }
        const budget = historyWeight(image).budget
        expect(budget).not.toBe(historyBudget)
        expect(historyWeight([{ type: 'image', data: 'A'.repeat(8192) }]).budget).toBe(budget)
        const free = [historyBudget.availableForPrefetch, budget.availableForPrefetch]
        const cache = new HistoryPageCache<{ url: string }>({ items: 6, bytes: 17000 })
        const text = vi.fn(async () => ({ url: 'example.png'.repeat(80) }))
        try {
            await cache.read('text', text, () => 1)
            const left = historyBudget.availableForPrefetch
            await cache.read('image', async () => image, () => 1)
            expect(historyBudget.availableForPrefetch).toBe(left)
            expect(budget.availableForPrefetch).toBeLessThan(free[1])
            await cache.read('text', text, () => 1)
            expect(text).toHaveBeenCalledOnce()
        } finally {
            cache.clear()
        }
        expect([historyBudget.availableForPrefetch, budget.availableForPrefetch]).toEqual(free)
    })

    it('keeps a recently revisited page while reclaiming a bounded reserve', async () => {
        const cache = new HistoryPageCache<number[]>({ items: 6, bytes: 1000 })
        const load = vi.fn(async () => [1, 2])
        const read = (key: string) => cache.read(key, load, page => page.length)
        await read('a'); await read('b'); await read('c')
        await read('a')
        await read('d')
        expect(load).toHaveBeenCalledTimes(4)
        await read('a')
        expect(load).toHaveBeenCalledTimes(4)
        await read('b')
        expect(load).toHaveBeenCalledTimes(5)
    })

    it('aborts a previous scope, frees occupied slots, and never starts its queued prefetch', async () => {
        const cache = new HistoryPageCache<number[]>({ items: 10, bytes: 1000 })
        const signals: AbortSignal[] = []
        const complete: Array<() => void> = []
        const load = vi.fn((signal: AbortSignal) => {
            signals.push(signal)
            // Deliberately leave the transport pending even after abort.
            return new Promise<number[]>(resolve => complete.push(() => resolve([1])))
        })
        const first = cache.read('a', load, page => page.length, undefined, undefined, 'old')
        const second = cache.read('b', load, page => page.length, undefined, undefined, 'old')
        const third = cache.read('c', load, page => page.length, undefined, undefined, 'old')
        const stopped = Promise.allSettled([first, second, third])
        expect(load).toHaveBeenCalledTimes(2)
        cache.clear('old')
        expect(signals.every(signal => signal.aborted)).toBe(true)
        expect((await stopped).every(result => result.status === 'rejected')).toBe(true)
        expect(load).toHaveBeenCalledTimes(2)
        const fresh = vi.fn(async () => [2])
        expect(await cache.read('a', fresh, page => page.length, undefined, undefined, 'new')).toEqual([2])
        complete.forEach(done => done())
        await Promise.resolve()
        expect(await cache.read('a', fresh, page => page.length, undefined, undefined, 'new')).toEqual([2])
        expect(fresh).toHaveBeenCalledOnce()
    })
})

describe('history scroll look-ahead', () => {
    it('responds to the first fast movement and rebases after a prepend without reversing intent', () => {
        const prefetch = new HistoryScrollPrefetch()
        prefetch.beginGesture(3600, 10000, 600, 0)
        expect(prefetch.sample(3200, 10000, 600, 16)).toEqual({ direction: 'older', pages: 4 })
        expect(prefetch.loadMargin('older', 600, 16)).toBe(1200)
        expect(prefetch.sample(6200, 13000, 600, 32)).toBeNull()
        expect(prefetch.loadMargin('newer', 600, 32)).toBe(200)
        expect(prefetch.sample(2800, 13000, 600, 48)).toEqual({ direction: 'older', pages: 4 })
    })

    it('gives slow pages more lead time without losing the estimate on a cache hit', () => {
        const prefetch = new HistoryScrollPrefetch()
        prefetch.beginGesture(2400, 10000, 600, 0)
        prefetch.sample(2300, 10000, 600, 100)
        const before = prefetch.loadMargin('older', 600, 100)
        prefetch.recordLoad(900)
        expect(prefetch.loadMargin('older', 600, 100)).toBeGreaterThan(before)
        prefetch.recordLoad(1)
        expect(prefetch.loadMargin('older', 600, 100)).toBeGreaterThan(before)
        expect(prefetch.sample(1900, 10000, 600, 400)).toEqual({ direction: 'older', pages: 2 })
    })

    it('drops the old fling speed on reversal and falls back to the ordinary edge after stopping', () => {
        const prefetch = new HistoryScrollPrefetch()
        prefetch.beginGesture(1000, 3000, 600, 0)
        prefetch.sample(600, 3000, 600, 16)
        prefetch.sample(603, 3000, 600, 32)
        expect(prefetch.loadMargin('older', 600, 32)).toBe(200)
        expect(prefetch.loadMargin('newer', 600, 32)).toBe(200)
        prefetch.sample(1200, 3000, 600, 48)
        expect(prefetch.loadMargin('newer', 600, 2000)).toBe(200)
    })
})
