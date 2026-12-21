import { record, text, type NativeEvent, type NativeRecord } from './transport'

// While a message is being written, Codex only sends unnumbered deltas.
// History and item lookup can both omit it until item/completed.
const MAX_ITEMS = 4
const MAX_CHARS = 1024 * 1024

export class NativeLiveText {
    private readonly items = new Map<string, NativeRecord>()
    active?: boolean

    observe(method: string, params: NativeRecord): void {
        if (method === 'turn/started' || method === 'thread/rolledBack' || method === 'thread/reverted') {
            this.items.clear()
            this.active = method === 'turn/started'
        } else if (method === 'turn/completed') {
            const turnId = record(params.turn).id
            for (const [id, start] of this.items) {
                if (!turnId || start.turnId === turnId) this.items.delete(id)
            }
            this.active = this.items.size > 0
        } else if (method === 'thread/status/changed') {
            this.active = record(params.status).type === 'active'
        } else if (method === 'item/started') {
            this.active = true
            const item = record(params.item)
            if ((item.type !== 'agentMessage' && item.type !== 'plan') || typeof item.id !== 'string') return
            if (this.items.size < MAX_ITEMS && String(item.text ?? '').length <= MAX_CHARS)
                this.items.set(item.id, { ...params, item: { ...item } })
        } else if (method === 'item/completed') {
            this.items.delete(String(record(params.item).id))
        } else if (method === 'item/agentMessage/delta' || method === 'item/plan/delta') {
            const id = String(params.itemId)
            const start = this.items.get(id)
            if (!start || start.turnId !== params.turnId) return
            const item = record(start.item)
            const next = (text(item.text) ?? '') + (text(params.delta) ?? '')
            if (next.length > MAX_CHARS) this.items.delete(id)
            else item.text = next
        }
    }

    replay(listener: (event: NativeEvent) => void): void {
        for (const params of this.items.values()) {
            listener({ method: 'item/started', params: { ...params, item: { ...record(params.item) } } })
        }
    }
}
