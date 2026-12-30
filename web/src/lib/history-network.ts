// Passive, tab-local estimates. No probes, URLs, payloads or telemetry.
// Time to headers includes Hub work. Body time includes JSON decoding and
// is a better predictor of readiness than advertised radio bandwidth.
export class HistoryNetwork {
    private headers = 0
    private body = 0
    private lastSample = 0
    private lastPage = 0
    private retryAt = 0

    observe(headersMs: number, pageBodyMs?: number): void {
        const now = Date.now()
        if (now - this.lastSample > 60_000) this.headers = this.body = 0
        this.lastSample = now
        const smooth = (old: number, sample: number) => {
            const value = Math.min(5000, Math.max(1, sample))
            return old ? old * 0.75 + value * 0.25 : value
        }
        this.headers = smooth(this.headers, headersMs)
        if (pageBodyMs !== undefined) {
            this.body = smooth(now - this.lastPage > 60_000 ? 0 : this.body, pageBodyMs)
            this.lastPage = now
        }
    }

    failure(): void {
        this.retryAt = Date.now() + 10_000
    }

    get pageMs(): number {
        if (!this.headers || Date.now() - this.lastSample > 60_000) return 500
        return Math.max(150, this.headers + (Date.now() - this.lastPage > 60_000 ? 150 : this.body || 150))
    }

    get depth(): number {
        const connection = typeof navigator === 'undefined' ? undefined :
            (navigator as Navigator & { connection?: { saveData?: boolean } }).connection
        if (connection?.saveData || Date.now() < this.retryAt ||
            (typeof document !== 'undefined' && document.visibilityState === 'hidden')) return 0
        if (this.pageMs > 2500) return 0
        if (this.pageMs > 1000 || !this.body || Date.now() - this.lastPage > 60_000) return 1
        return this.pageMs > 450 ? 2 : 4
    }
}

export const historyNetwork = new HistoryNetwork()
