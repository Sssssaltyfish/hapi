import { afterEach, expect, it, vi } from 'vitest'
import {
    bindHistoryTelemetry, clearHistoryMetrics, exportHistoryMetrics, historyMetricsEnabled,
    recordHistoryMetric, recordToolMetric, setHistoryMetricsEnabled,
} from './history-metrics'

afterEach(async () => {
    await setHistoryMetricsEnabled(false)
    await clearHistoryMetrics()
})

it('keeps bounded distributions across stop and export without collecting when disabled', async () => {
    expect(historyMetricsEnabled()).toBe(false)
    recordHistoryMetric('miss', 'fast', 20)
    await setHistoryMetricsEnabled(true)
    recordHistoryMetric('boundary', 'transfer', 150, 8192)
    recordHistoryMetric('boundary', 'transfer', 30000)
    await setHistoryMetricsEnabled(false)
    recordHistoryMetric('boundary', 'transfer', 1)
    const report = await exportHistoryMetrics()
    expect(Object.keys(report.counters)).toEqual(['transfer.boundary'])
    const row = report.counters['transfer.boundary']!
    expect(row.count).toBe(2)
    expect(row.ms?.bins[report.bucketUpperInclusive.ms.indexOf(150)]).toBe(1)
    expect(row.ms?.bins.at(-1)).toBe(1)
    expect(row.bytes?.sum).toBe(8192)
    expect((await exportHistoryMetrics()).counters).toEqual(report.counters)
})

it('discards pending data if another tab cleared metrics before this tab could flush', async () => {
    await setHistoryMetricsEnabled(true)
    recordHistoryMetric('miss', 'unknown')
    const key = 'hapi.historyMetrics.v2:'
    const state = JSON.parse(localStorage.getItem(key)!)
    localStorage.setItem(key, JSON.stringify({ ...state, reset: state.reset + 1 }))
    expect((await exportHistoryMetrics()).counters).toEqual({})
    recordToolMetric('patch', 'open')
    expect((await exportHistoryMetrics()).counters['patch.open']).toEqual({ count: 1 })
    recordHistoryMetric('hit', 'fast')
    expect((await exportHistoryMetrics()).counters['fast.hit']?.count).toBe(1)
})

it('retries only the current account snapshot and clears it with a higher revision', async () => {
    vi.useFakeTimers()
    const upload = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined)
    const bind = (key: string) => bindHistoryTelemetry({
        getConversationCacheScope: () => ({ persistent: true, key }),
        syncHistoryMetrics: upload,
    })
    let unbind = bind('a')
    try {
        await setHistoryMetricsEnabled(true)
        recordHistoryMetric('hit', 'fast')
        await vi.advanceTimersByTimeAsync(10010)
        expect(upload).toHaveBeenCalledTimes(1)
        unbind?.()
        unbind = bind('b')
        await vi.advanceTimersByTimeAsync(30000)
        expect(upload).toHaveBeenCalledTimes(1)
        expect(historyMetricsEnabled()).toBe(false)
        unbind?.()
        unbind = bind('a')
        await vi.advanceTimersByTimeAsync(50)
        expect(upload.mock.calls[1][0]).toEqual(upload.mock.calls[0][0])
        await setHistoryMetricsEnabled(false)
        await clearHistoryMetrics()
        await vi.advanceTimersByTimeAsync(50)
        const first = upload.mock.calls[0][0]
        expect(upload.mock.calls[2][0]).toEqual({ source: first.source, revision: first.revision + 1 })
    } finally {
        unbind?.()
        vi.useRealTimers()
    }
})
