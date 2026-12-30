const events = [
    'hit', 'prefetchHit', 'prefetchJoin', 'join', 'miss', 'prefetch', 'unused', 'cancel', 'busy',
    'failure', 'tailStart', 'tailTake', 'tailDrop', 'detail', 'detailError', 'competing',
    'foreground', 'admitted', 'windowHit', 'windowMiss', 'boundary',
    'headers', 'body', 'wire',
    'under2Mbps', '2to8Mbps', '8to32Mbps', 'over32Mbps',
] as const
const groups = ['unknown', 'fast', 'latency', 'transfer', 'slow'] as const
export type HistoryMetric = typeof events[number]
export type HistoryClass = typeof groups[number]

const tools = ['read', 'search', 'command', 'mutation', 'web', 'other', 'patch', 'mcp', 'ptc'] as const
export type ToolMetricKind = typeof tools[number]
type ToolEvent = 'visible' | 'open'
const allGroups = [...groups, ...tools] as const
const allEvents = [...events, 'visible', 'open'] as const

const storageKey = 'hapi.historyMetrics.v1'
// Non-cumulative histograms. The final bin includes all values above the last boundary.
const msUpper = [0, 10, 25, 50, 75, 100, 150, 200, 300, 450, 600, 800, 1000, 1500, 2000, 2500, 4000, 8000, 15000]
const bytesUpper = [0, 4, 16, 32, 64, 128, 256, 512, 1024, 2048, 4096].map(kib => kib * 1024)

type Histogram = { sum: number; bins: number[] }
type Counter = { count: number; ms?: Histogram; bytes?: Histogram }
type Summary = {
    first: number
    last: number
    counters: Partial<Record<`${HistoryClass | ToolMetricKind}.${HistoryMetric | ToolEvent}`, Counter>>
}
type Stored = Summary & { enabled: boolean; reset: number }

const empty = (): Summary => ({ first: 0, last: 0, counters: {} })
const histogram = (upper: number[]): Histogram => ({ sum: 0, bins: Array(upper.length + 1).fill(0) })

function add(dist: Histogram, upper: number[], n: number) {
    const index = upper.findIndex(limit => n <= limit)
    dist.bins[index < 0 ? upper.length : index]++
    dist.sum += n
}

function merge(target: Summary, source: Summary) {
    if (!source.last) return
    target.first = Math.min(target.first || source.first, source.first)
    target.last = Math.max(target.last, source.last)
    for (const group of allGroups) for (const event of allEvents) {
        const key = `${group}.${event}` as const
        const from = source.counters[key]
        if (!from) continue
        const to: Counter = target.counters[key] ??= { count: 0 }
        to.count += Number(from.count) || 0
        for (const unit of ['ms', 'bytes'] as const) {
            const sample = from[unit]
            if (!sample) continue
            const dist = to[unit] ??= histogram(unit === 'ms' ? msUpper : bytesUpper)
            dist.sum += Number(sample.sum) || 0
            for (let i = 0; i < dist.bins.length; i++) dist.bins[i] += Number(sample.bins[i]) || 0
        }
    }
}

function readStored(): Stored {
    const data: Stored = { ...empty(), enabled: false, reset: 0 }
    const raw = localStorage.getItem(storageKey)
    if (!raw) return data
    try {
        const stored: Stored = JSON.parse(raw)
        merge(data, stored)
        data.enabled = stored.enabled === true
        data.reset = Number(stored.reset) || 0
    } catch {
        return { ...empty(), enabled: false, reset: 0 }
    }
    return data
}

let enabled = false
let reset = 0
let pending = empty()
let timer: ReturnType<typeof setTimeout> | undefined
const listeners = new Set<() => void>()

function sync(data: Stored) {
    if (data.reset === reset && data.enabled === enabled) return
    if (data.reset !== reset) pending = empty()
    reset = data.reset
    enabled = data.enabled
    for (const notify of listeners) notify()
}

export const historyMetricsEnabled = () => enabled
export const historyMetricsEpoch = () => enabled ? reset + 1 : 0
export function subscribeHistoryMetrics(notify: () => void) {
    listeners.add(notify)
    return () => { listeners.delete(notify) }
}

// Serialize read/merge/write across tabs. Clear advances a generation so a
// suspended tab cannot restore old samples when it wakes up.
async function update(action: 'flush' | 'export' | 'clear' | boolean) {
    const commit = () => {
        const data = readStored()
        if (action === 'clear') {
            Object.assign(data, empty())
            data.reset++
        } else if (data.reset === reset) {
            merge(data, pending)
        }
        if (typeof action === 'boolean') data.enabled = action
        if (pending.last || action === 'clear' || typeof action === 'boolean') {
            localStorage.setItem(storageKey, JSON.stringify(data))
        }
        pending = empty()
        clearTimeout(timer)
        timer = undefined
        sync(data)
        return data
    }
    return navigator.locks ? navigator.locks.request(storageKey, commit) : commit()
}

function flush() {
    if (!pending.last) return
    void update('flush').catch(() => { timer = undefined })
}

if (typeof window !== 'undefined') {
    const refresh = () => {
        try { sync(readStored()) } catch { enabled = false }
        if (!enabled) flush()
    }
    refresh()
    window.addEventListener('storage', event => {
        if (event.key === storageKey || event.key === null) refresh()
    })
    window.addEventListener('pageshow', refresh)
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) flush()
    })
}

export function recordHistoryMetric(event: HistoryMetric, group: HistoryClass, ms?: number, bytes?: number): void {
    record(group, event, ms, bytes)
}

export function recordToolMetric(kind: ToolMetricKind, event: ToolEvent): void {
    record(kind, event)
}

function record(group: HistoryClass | ToolMetricKind, event: HistoryMetric | ToolEvent, ms?: number, bytes?: number) {
    if (!enabled) return
    pending.last = Date.now()
    pending.first ||= pending.last
    const counter: Counter = pending.counters[`${group}.${event}`] ??= { count: 0 }
    counter.count++
    if (ms !== undefined && Number.isFinite(ms) && ms >= 0) add(counter.ms ??= histogram(msUpper), msUpper, ms)
    if (bytes !== undefined && Number.isFinite(bytes) && bytes >= 0) add(counter.bytes ??= histogram(bytesUpper), bytesUpper, bytes)
    timer ??= setTimeout(flush, 5000)
}

export const setHistoryMetricsEnabled = (value: boolean) => update(value)
export const clearHistoryMetrics = () => update('clear')

export async function exportHistoryMetrics() {
    const { first, last, counters } = await update('export')
    return {
        version: 1,
        appVersion: typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : undefined,
        exportedAt: new Date().toISOString(),
        firstSampleAt: first ? new Date(first).toISOString() : null,
        lastSampleAt: last ? new Date(last).toISOString() : null,
        bucketUpperInclusive: { ms: [...msUpper, null], bytes: [...bytesUpper, null] },
        counters,
    }
}
