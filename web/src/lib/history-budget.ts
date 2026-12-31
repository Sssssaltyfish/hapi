type Entry = { bytes: number; evict: () => void }

// Segmented LRU. A scan fills the probationary segment without displacing
// frequently revisited windows. Speculative reads never promote each other.
export class HistoryBudget {
    private readonly cold = new Map<object, Entry>()
    private readonly hot = new Map<object, Entry>()
    private used = 0
    private protectedBytes = 0

    constructor(readonly limit: number) {}

    get availableForPrefetch(): number {
        return Math.max(0, this.limit - this.used)
    }

    forget(owner: object): void {
        const entry = this.hot.get(owner) ?? this.cold.get(owner)
        if (!entry) return
        if (this.hot.delete(owner)) this.protectedBytes -= entry.bytes
        else this.cold.delete(owner)
        this.used -= entry.bytes
    }

    touch(owner: object): void {
        const entry = this.hot.get(owner) ?? this.cold.get(owner)
        if (!entry) return
        this.forget(owner)
        this.insert(owner, entry, true)
    }

    retain(owner: object, bytes: number, evict: () => void, speculative = false): void {
        const hot = this.hot.has(owner)
        const old = this.hot.get(owner) ?? this.cold.get(owner)
        if (bytes > this.limit || (speculative && bytes > this.availableForPrefetch)) {
            this.forget(owner)
            evict()
            return
        }
        if (old) {
            this.used -= old.bytes
            if (hot) this.protectedBytes -= old.bytes
        }
        this.insert(owner, { bytes, evict }, hot)
    }

    private insert(owner: object, entry: Entry, hot: boolean): void {
        this.used += entry.bytes
        if (hot) this.protectedBytes += entry.bytes
        const segment = hot ? this.hot : this.cold
        segment.set(owner, entry)
        while (this.protectedBytes > this.limit * 0.75) {
            const [key, demoted] = this.hot.entries().next().value!
            this.hot.delete(key)
            this.protectedBytes -= demoted.bytes
            this.cold.set(key, demoted)
        }
        while (this.used > this.limit) {
            const [key, victim] = this.cold.entries().next().value!
            this.forget(key)
            victim.evict()
        }
    }
}

export const historyBudget = new HistoryBudget(24 * 1024 * 1024)

// Raw SSE, old servers and local optimistic rows can still contain binary
// payloads. Preserve the entire containing snapshot in a separate bounded
// segment: stripping fields would break replay, counting just the reference
// would hide retained bytes, and oversized snapshots should evict only themselves.
const inlineMediaBudget = new HistoryBudget(16 * 1024 * 1024)
type Weight = { bytes: number; budget: HistoryBudget }
const weights = new WeakMap<object, Weight>()

// Estimate immutable JSON records without serializing multi-MiB strings.
// A stream delta invalidates only the changed row, not the rest of the page.
export function historyWeight(value: unknown, depth = 0): Weight {
    if (depth > 80) return { bytes: Infinity, budget: historyBudget }
    if (!value || typeof value !== 'object') {
        const inline = typeof value === 'string' &&
            /data:(?:image|video|audio)\/[^\s,;]{1,80}(?:;[^\s,]{1,96})?,/i.test(value)
        return { bytes: 16 + String(value).length * 2, budget: inline ? inlineMediaBudget : historyBudget }
    }
    const cached = weights.get(value)
    if (cached) return cached
    const row = value as Record<string, unknown>
    let bytes = 64
    let budget = historyBudget
    for (const key of Object.keys(row)) {
        const part = row[key]
        const weight = historyWeight(part, depth + 1)
        bytes += key.length * 2 + weight.bytes + 8
        if (weight.budget === inlineMediaBudget || (typeof part === 'string' && part.length > 0 && (
            /^(?:dataBase64|base64|b64_json|imageBase64|audioBase64|videoBase64)$/i.test(key)
            || (key === 'data' && (row.mimeType || row.media_type || row.type === 'base64' ||
                row.type === 'image' || row.type === 'audio' || row.type === 'video'))
            || (key === 'result' && row.type === 'imageGeneration')
        ))) budget = inlineMediaBudget
    }
    const weight = { bytes, budget }
    weights.set(value, weight)
    return weight
}
