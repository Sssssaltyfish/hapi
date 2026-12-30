import { recordHistoryMetric, type HistoryClass } from './history-metrics'

const KiB = 1024
const freshness = 60_000
const smooth = (old: number, value: number) => old ? old * 0.75 + value * 0.25 : value
const pageSizes = new WeakMap<object, number>()

export function transferredBytes(value: unknown): number | undefined {
    return value && typeof value === 'object' ? pageSizes.get(value) : undefined
}

// Resource Timing distinguishes compressed bytes and responseEnd from JSON
// work. Timings can be absent (WebViews, cross-origin or a full browser buffer).
function transfer(response: Response, start: number, end: number) {
    const length = Number(response.headers?.get?.('content-length'))
    const fallback = { bytes: length > 0 ? length : undefined, ms: undefined }
    if (!response.url || !performance.getEntriesByName) return fallback
    const entry = performance.getEntriesByName(response.url, 'resource').at(-1) as PerformanceResourceTiming | undefined
    if (!entry?.encodedBodySize || !entry.responseStart || entry.startTime < start - 1 ||
        entry.responseEnd > end + 1 || entry.responseEnd < entry.responseStart) return fallback
    return { bytes: entry.encodedBodySize, ms: entry.responseEnd - entry.responseStart }
}

// One passive, tab-local estimate. Compute how early to start from full page
// readiness, but budget speculation according to time on the shared link.
export class HistoryNetwork {
    private headers = 0
    private body = 0
    private lastPage = 0
    private retryAt = 0
    private bytes = 0
    private msPerByte = 0
    private sizedAt = 0
    private foreground = 0
    private speculation?: { controller: AbortController; headersAt?: number; demanded?: boolean }

    observe(headersMs: number, bodyMs: number, bytes?: number, wireMs?: number): void {
        const now = Date.now()
        if (now - this.lastPage > freshness) this.headers = this.body = 0
        this.lastPage = now
        this.headers = smooth(this.headers, Math.min(5000, Math.max(1, headersMs)))
        this.body = smooth(this.body, Math.min(5000, Math.max(1, bodyMs)))
        // Tiny deltas mostly measure timer precision and browser scheduling.
        if (bytes && bytes >= 8 * KiB) {
            if (now - this.sizedAt > freshness) this.bytes = this.msPerByte = 0
            this.sizedAt = now
            this.bytes = smooth(this.bytes, bytes)
            this.msPerByte = smooth(this.msPerByte, Math.max(1, wireMs ?? bodyMs) / bytes)
        }
        const group = this.group
        recordHistoryMetric('headers', group, headersMs)
        recordHistoryMetric('body', group, bodyMs, bytes)
        if (wireMs !== undefined) recordHistoryMetric('wire', group, wireMs, bytes)
        // Keep the joint distribution (header wait × effective rate) without
        // storing individual requests. Ignore sub-tick and tiny responses.
        if (wireMs && wireMs >= 10 && bytes && bytes >= 16 * KiB) {
            const mbps = bytes / (125 * wireMs)
            const band = mbps < 2 ? 'under2Mbps' : mbps < 8 ? '2to8Mbps' : mbps < 32 ? '8to32Mbps' : 'over32Mbps'
            recordHistoryMetric(band, group, headersMs)
        }
    }

    failure(): void {
        this.retryAt = Date.now() + 10_000
    }

    get pageMs(): number {
        if (!this.body || Date.now() - this.lastPage > freshness) return 500
        return Math.max(150, this.headers + this.body)
    }

    get pageBytes(): number {
        return Date.now() - this.sizedAt > freshness || !this.bytes ? 128 * KiB : this.bytes
    }

    private get transferMs(): number {
        return Date.now() - this.sizedAt > freshness || !this.bytes ? this.body : this.bytes * this.msPerByte
    }

    get group(): HistoryClass {
        if (!this.body || Date.now() - this.lastPage > freshness) return 'unknown'
        const costly = this.transferMs > 200
        if (this.headers >= 300) return costly ? 'slow' : 'latency'
        return costly ? 'transfer' : 'fast'
    }

    get depth(): number {
        const connection = typeof navigator === 'undefined' ? undefined :
            (navigator as Navigator & { connection?: { saveData?: boolean } }).connection
        if (connection?.saveData || Date.now() < this.retryAt ||
            (typeof document !== 'undefined' && document.visibilityState === 'hidden')) return 0
        if (this.pageMs > 2500) return 0
        if (this.group === 'unknown') return 1
        // Reserve at most 400ms of predicted link time or 512 KiB per
        // look-ahead, allowing a single directed read on a constrained link.
        return Math.max(1, Math.floor(Math.min(4, 400 / this.transferMs, 512 * KiB / this.pageBytes)))
    }

    reserve(controller: AbortController): boolean {
        if (this.foreground || this.speculation || !this.depth) return false
        this.speculation = { controller }
        return true
    }

    promote(controller: AbortController): void {
        if (this.speculation?.controller === controller) this.speculation.demanded = true
    }

    release(controller: AbortController): void {
        if (this.speculation?.controller === controller) this.speculation = undefined
    }

    // A matching demand adopts the original request before a different page
    // can preempt it. Only a speculative cache read can be cancelled here.
    private begin(signal?: AbortSignal | null) {
        const other = this.speculation
        if (other && other.controller.signal === signal) return other
        this.foreground++
        if (other && !other.demanded && !other.controller.signal.aborted) {
            recordHistoryMetric('competing', this.group)
            const elapsed = other.headersAt === undefined ? 0 : performance.now() - other.headersAt
            if (this.depth < 2 && elapsed < Math.max(80, this.transferMs * 0.75)) other.controller.abort()
        }
        return undefined
    }

    async track<T>(signal: AbortSignal | null | undefined, request: (received: (res: Response) => void) => Promise<T>): Promise<T> {
        const slot = this.begin(signal)
        const started = performance.now()
        let response: Response | undefined
        let headersAt = started
        try {
            const value = await request(res => {
                response = res
                headersAt = performance.now()
                if (slot) slot.headersAt = headersAt
            })
            if (response?.ok && !signal?.aborted) {
                const end = performance.now()
                const { bytes, ms } = transfer(response, started, end)
                if (bytes && value && typeof value === 'object') pageSizes.set(value, bytes)
                this.observe(headersAt - started, end - headersAt, bytes, ms)
            }
            return value
        } finally {
            if (!slot) this.foreground--
        }
    }
}

export const historyNetwork = new HistoryNetwork()
