// Charge a UTF-16 serialized estimate, not the current renderer or its DOM.
// Message records are immutable: appending a delta only remeasures the changed row.
const weights = new WeakMap<object, number>()

export function historyBytes(value: unknown): number {
    if (Array.isArray(value)) return value.reduce<number>((total, item) => total + historyBytes(item) + 8, 16)
    if (!value || typeof value !== 'object') return 16 + String(value).length * 2
    let bytes = weights.get(value)
    if (bytes === undefined) {
        bytes = JSON.stringify(value).length * 2 + 64
        weights.set(value, bytes)
    }
    return bytes
}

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
