import {
    allGroups, allEvents, msUpper, bytesUpper,
    type HistoryMetric, type HistoryClass, type ToolMetricKind, type ToolEvent,
    type HistoryReport, type HistoryDelete,
} from '@hapi/protocol/historyMetrics'
import type { ApiClient } from '@/api/client'
import { randomId } from './randomId'
export type { HistoryMetric, HistoryClass, ToolMetricKind } from '@hapi/protocol/historyMetrics'

type Histogram = { sum: number; bins: number[] }
type Counter = { count: number; ms?: Histogram; bytes?: Histogram }
type Summary = {
    first: number
    last: number
    counters: Partial<Record<`${HistoryClass | ToolMetricKind}.${HistoryMetric | ToolEvent}`, Counter>>
}
type Stored = Summary & {
    enabled: boolean
    reset: number
    source: string
    revision: number
    ack: number
    deleted: number
    nextSend: number
    failures: number
}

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

// Never upload the old browser-only v1 store. Each authenticated account
// has its own opt-in, random stream id and single replaceable snapshot.
type Sender = Pick<ApiClient, 'getConversationCacheScope' | 'syncHistoryMetrics'>
type Status = 'off' | 'waiting' | 'pending' | 'synced' | 'retry'
const prefix = 'hapi.historyMetrics.v2:'
let key = prefix
let sender: Sender | undefined
let enabled = false
let reset = 0
let pending = empty()
let status: Status = 'off'
let timer: ReturnType<typeof setTimeout> | undefined
let sendTimer: ReturnType<typeof setTimeout> | undefined
let flight: AbortController | undefined
const listeners = new Set<() => void>()

function readStored(): Stored {
    const data: Stored = { ...empty(), enabled: false, reset: 0, source: '', revision: 0, ack: 0,
        deleted: 0, nextSend: 0, failures: 0 }
    const raw = localStorage.getItem(key)
    if (raw) {
        const stored: Stored = JSON.parse(raw)
        merge(data, stored)
        data.enabled = stored.enabled === true
        data.source = stored.source
        for (const field of ['reset', 'revision', 'ack', 'deleted', 'nextSend', 'failures'] as const) {
            if (Number.isSafeInteger(stored[field])) data[field] = stored[field]
        }
    }
    return data
}

export const historyMetricsEnabled = () => enabled
export const historyMetricsEpoch = () => enabled ? reset + 1 : 0
export const historyTelemetryStatus = () => status
export function subscribeHistoryMetrics(notify: () => void) {
    listeners.add(notify)
    return () => { listeners.delete(notify) }
}

function due(data: Stored) {
    return data.deleted > data.ack || (data.enabled && data.revision > data.ack)
}

function sync(data: Stored) {
    const changed = data.reset !== reset || data.enabled !== enabled
    if (data.reset !== reset) pending = empty()
    if (changed) flight?.abort()
    reset = data.reset
    enabled = data.enabled
    const next: Status = due(data) ? data.failures ? 'retry' : 'pending'
        : !enabled ? 'off' : data.last ? 'synced' : 'waiting'
    clearTimeout(sendTimer)
    if (sender && !flight && due(data)) {
        sendTimer = setTimeout(send, Math.min(300_000, Math.max(0, data.nextSend - Date.now())))
    }
    if (!changed && next === status) return
    status = next
    for (const notify of listeners) notify()
}

// Serialize only local work. Neither collecting samples nor switching accounts
// waits on network I/O. Another tab can safely retransmit the same revision.
function locked<T>(fn: () => T): Promise<T> {
    const owner = key
    const run = () => {
        if (owner !== key) throw new Error('Telemetry scope changed')
        return fn()
    }
    return navigator.locks ? navigator.locks.request(owner, run) : Promise.resolve().then(run)
}

function update(action: 'flush' | 'export' | 'clear' | boolean) {
    return locked(() => {
        const data = readStored()
        if (action === 'clear') {
            Object.assign(data, empty())
            data.reset++
            if (data.source) data.deleted = ++data.revision
            data.nextSend = data.failures = 0
        } else if (pending.last && data.reset === reset) {
            merge(data, pending)
            data.source ||= randomId()
            data.revision++
            if (!data.nextSend) data.nextSend = Date.now() + 5000
        }
        if (typeof action === 'boolean') data.enabled = action
        if (pending.last || action === 'clear' || typeof action === 'boolean') {
            localStorage.setItem(key, JSON.stringify(data))
        }
        pending = empty()
        clearTimeout(timer)
        timer = undefined
        sync(data)
        return data
    })
}

async function send() {
    const api = sender
    if (!api || flight) return
    const owner = key
    const controller = flight = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 15_000)
    try {
        const snapshot = await locked((): HistoryReport | HistoryDelete | undefined => {
            const data = readStored()
            if (!due(data) || data.nextSend > Date.now()) return
            // A short lease limits duplicate uploads across tabs, and expires
            // if this tab closes before receiving the acknowledgement.
            data.nextSend = Date.now() + 20_000
            localStorage.setItem(key, JSON.stringify(data))
            const { source, revision, first, last, counters } = data
            return data.deleted > data.ack ? { source, revision: data.deleted }
                : { version: 1, source, revision, first, last, counters }
        })
        if (!snapshot || owner !== key || prefix + api.getConversationCacheScope().key !== owner) return
        const ok = await api.syncHistoryMetrics(snapshot, controller.signal).then(() => true, () => false)
        if (owner !== key) return
        await locked(() => {
            const data = readStored()
            if (snapshot.source !== data.source || data.ack >= snapshot.revision || snapshot.revision < data.deleted) return
            if (ok) data.ack = snapshot.revision
            data.failures = ok ? 0 : Math.min(6, data.failures + 1)
            data.nextSend = Date.now() + (ok ? ('version' in snapshot ? 90_000 : 0)
                : Math.min(300_000, 5000 * 2 ** data.failures))
            localStorage.setItem(key, JSON.stringify(data))
        })
    } catch { /* Storage can disappear on logout. */ }
    finally {
        clearTimeout(timeout)
        if (flight === controller) {
            flight = undefined
            refresh()
        }
    }
}

function flush() {
    if (pending.last) void update('flush').catch(() => { timer = undefined })
}

function refresh() {
    try { sync(readStored()) } catch { enabled = false }
}

export function bindHistoryTelemetry(api: Sender | null | undefined) {
    const scope = api?.getConversationCacheScope?.()
    if (!api || !scope?.persistent) return
    sender = api
    key = prefix + scope.key
    refresh()
    const onStorage = (event: StorageEvent) => {
        if (event.key === key || event.key === null) refresh()
    }
    const onVisibility = () => document.hidden ? flush() : refresh()
    window.addEventListener('storage', onStorage)
    window.addEventListener('pageshow', refresh)
    window.addEventListener('online', refresh)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
        window.removeEventListener('storage', onStorage)
        window.removeEventListener('pageshow', refresh)
        window.removeEventListener('online', refresh)
        document.removeEventListener('visibilitychange', onVisibility)
        clearTimeout(timer)
        clearTimeout(sendTimer)
        flight?.abort()
        flight = undefined
        sender = undefined
        timer = sendTimer = undefined
        key = prefix
        pending = empty()
        enabled = false
        reset = 0
        status = 'off'
        for (const notify of listeners) notify()
    }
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
