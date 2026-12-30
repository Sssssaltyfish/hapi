import { afterEach, expect, it, vi } from 'vitest'
import { createSseVisibilityReporter } from './sseVisibility'

afterEach(() => vi.useRealTimers())

it('sends only a changed visibility and serializes rapid changes on one subscription', async () => {
    let resolve!: () => void
    const api = { setVisibility: vi.fn().mockImplementationOnce(() => new Promise<void>(r => { resolve = r })).mockResolvedValue(undefined) }
    const reporter = createSseVisibilityReporter(api, 'sub', 'visible', vi.fn())
    reporter.report('visible')
    expect(api.setVisibility).not.toHaveBeenCalled()
    reporter.report('hidden')
    reporter.report('visible')
    expect(api.setVisibility).toHaveBeenCalledTimes(1)
    resolve()
    await Promise.resolve()
    expect(api.setVisibility.mock.calls.map(([payload]) => payload)).toEqual([
        { subscriptionId: 'sub', visibility: 'hidden' },
        { subscriptionId: 'sub', visibility: 'visible' }
    ])
    reporter.stop()
})

it('reasserts the latest state after an ambiguous failure but stops on a missing subscription', async () => {
    vi.useFakeTimers()
    const api = { setVisibility: vi.fn().mockRejectedValueOnce(new Error('network')).mockRejectedValue({ status: 404 }) }
    const missing = vi.fn()
    const reporter = createSseVisibilityReporter(api, 'sub', 'visible', missing)
    reporter.report('hidden')
    await vi.advanceTimersByTimeAsync(200)
    reporter.report('visible')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(api.setVisibility).toHaveBeenCalledTimes(2)
    expect(api.setVisibility.mock.calls[1]?.[0]).toEqual({ subscriptionId: 'sub', visibility: 'visible' })
    expect(missing).toHaveBeenCalledTimes(1)
})

it('aborts in-flight reports and ignores a late 404 after replacement', async () => {
    let reject!: (error: unknown) => void
    const api = { setVisibility: vi.fn(() => new Promise<void>((_, fail) => { reject = fail })) }
    const missing = vi.fn()
    const reporter = createSseVisibilityReporter(api, 'old', 'hidden', missing)
    reporter.report('visible')
    reporter.stop()
    expect(vi.mocked(api.setVisibility).mock.calls[0]).toEqual([expect.anything(), expect.objectContaining({ aborted: true })])
    reject({ status: 404 })
    await Promise.resolve()
    expect(missing).not.toHaveBeenCalled()
})
