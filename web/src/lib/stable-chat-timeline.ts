import type { ThreadMessageLike } from '@assistant-ui/react'
import { buildVisibleChatBlocks, getToolGroupEntries, type ToolGroupingPreferences, type VisibleChatBlock, type VisibleChatBlockRole } from '@/chat/toolGroups'
import type { ChatBlock } from '@/chat/types'
import type { HistoryDirection } from './history-page-cache'

export type TimelineHistoryLocator =
    | { kind: 'runner'; beforeAt: number; beforeSeq: number | null; epoch?: number; targetMessageId: string }
    | { kind: 'native'; turnId: string; itemId: string }

/** Geometry belongs to the list; these descriptors never retain message payloads. */
export type TimelineRow = Readonly<{
    id: string
    role: VisibleChatBlockRole
    sourceIds: readonly string[]
    createdAt: number
    resident: boolean
    current: boolean
    locator?: TimelineHistoryLocator
}>

export type TimelineRowSnapshot = { role: VisibleChatBlockRole; text: string }

export type MaterializedTimelineRow = {
    role: VisibleChatBlockRole
    blocks: readonly VisibleChatBlock[]
    sourceIds: readonly string[]
    createdAt: number
    metadataKey: string
    transient?: boolean
    toolGroupsCollapsed?: boolean
    groupingKey?: string
    project: (id: string, blocks: readonly VisibleChatBlock[], previous?: ThreadMessageLike) => ThreadMessageLike
}

export type TimelineProjection = Readonly<{ message: ThreadMessageLike }>

type CachedProjection = {
    blocks: readonly VisibleChatBlock[]
    metadataKey: string
    projection: TimelineProjection
    bytes?: number
    touched: number
    complete: boolean
    project: MaterializedTimelineRow['project']
}

type KnownRow = {
    id: string
    role: VisibleChatBlockRole
    sourceIds: Set<string>
    requiredKeys: Set<string>
    sourceOrder: string[]
    locators: Map<string, TimelineHistoryLocator>
    createdAt: number
    ordinal: number
    locator?: TimelineHistoryLocator
    transient?: boolean
    groupingKey?: string
}

function canShareRow(row: KnownRow, source: MaterializedTimelineRow): boolean {
    return row.role === source.role && (row.groupingKey === source.groupingKey
        || (row.groupingKey?.includes(':unclassified:') === true && source.groupingKey !== undefined))
}

function atomicKeys(blocks: readonly VisibleChatBlock[]): string[] {
    return flattenGroups(blocks).map(block => `${block.kind}:${block.id}`)
}

function flattenGroups(blocks: readonly VisibleChatBlock[]): ChatBlock[] {
    return blocks.flatMap<ChatBlock>(block => block.kind === 'tool-group' ? getToolGroupEntries(block) : [block])
}

// A snapshot can correct the order of both rows and blocks within a row.
// Only move shared keys, leaving positions outside the current page intact.
function reorderShared(order: string[], known: Set<string>, visible: Set<string>) {
    const observed = [...visible].filter(id => known.has(id))
    let next = 0
    for (let index = 0; index < order.length; index++) {
        if (visible.has(order[index])) order[index] = observed[next++]
    }
}

function mergeOrderedKeys(previous: readonly string[], incoming: readonly string[], fromCache = false): string[] {
    const order = [...previous]
    const known = new Set(previous)
    if (!fromCache) reorderShared(order, known, new Set(incoming))
    for (let index = 0; index < incoming.length; index++) {
        const id = incoming[index]
        if (known.has(id)) continue
        const following = incoming.slice(index + 1).find(candidate => known.has(candidate))
        const preceding = incoming.slice(0, index).findLast(candidate => known.has(candidate))
        if (following) order.splice(order.indexOf(following), 0, id)
        else if (preceding) order.splice(order.indexOf(preceding) + 1, 0, id)
        else order.push(id)
        known.add(id)
    }
    return order
}

function sameBlocks(a: readonly VisibleChatBlock[], b: readonly VisibleChatBlock[]): boolean {
    return a.length === b.length && a.every((block, index) => {
        const previous = b[index]
        if (block === previous) return true
        // Tool grouping is rebuilt by the bounded reducer even when all tools
        // are unchanged. Compare its small presentation envelope explicitly.
        if (block.kind !== 'tool-group' || previous?.kind !== 'tool-group') return false
        const entries = getToolGroupEntries(block)
        const previousEntries = getToolGroupEntries(previous)
        return block.id === previous.id
            && block.defaultOpen === previous.defaultOpen
            && block.historyState === previous.historyState
            && block.activityTitle === previous.activityTitle
            && block.presentationMode === previous.presentationMode
            && block.roundSummary === previous.roundSummary
            && entries.length === previousEntries.length
            && entries.every((entry, entryIndex) => entry === previousEntries[entryIndex])
    })
}

/** Merge only fragments already proven to share a row by source identity. */
function mergeRowBlocks(previous: readonly VisibleChatBlock[], incoming: readonly VisibleChatBlock[], sourceOrder: readonly string[], toolGroupsCollapsed?: boolean, grouping?: ToolGroupingPreferences): readonly VisibleChatBlock[] {
    if (previous.length === 0) return incoming
    if (incoming.length === 0) return previous
    if (sameBlocks(previous, incoming)) return previous
    const old = flattenGroups(previous)
    const next = flattenGroups(incoming)
    const key = (block: VisibleChatBlock) => `${block.kind}:${block.id}`
    const byKey = new Map(old.map(block => [key(block), block]))
    for (const block of next) byKey.set(key(block), block)
    const order = sourceOrder.filter(id => byKey.has(id))
    const groups = incoming.filter(block => block.kind === 'tool-group')
    const previousGroups = previous.filter(block => block.kind === 'tool-group')
    return buildVisibleChatBlocks(order.map(id => byKey.get(id)!), {
        hasMoreMessages: groups[0]?.needsOlderHistory ?? false,
        insideAssistantRow: true,
        previousGroups,
        ...grouping,
        toolGroupsCollapsed: toolGroupsCollapsed ?? !(groups[0]?.defaultOpen ?? previousGroups[0]?.defaultOpen ?? false),
    })
}

/**
 * Session-local logical index, independent of the bounded source window.
 * Only identifiers and history locators survive projection eviction. A sparse
 * segment is never joined to another merely because their timestamps touch.
 */
export class StableChatTimeline {
    private readonly known = new Map<string, KnownRow>()
    private readonly aliases = new Map<string, string>()
    private readonly payloads = new Map<string, CachedProjection>()
    private order: string[] = []
    private clock = 0
    private ordinal = 0
    private rows: readonly TimelineRow[] = []
    private viewportPins = new Set<string>()
    private toolGroupsCollapsed: boolean | undefined

    constructor(private readonly retainedPayloadBytes = 8 * 1024 * 1024) {}

    readonly resolveRowId = (alias: string): string | null => this.aliases.get(alias) ?? null

    /** The measured list updates this without rebuilding any row payload. */
    readonly pinTimelineRows = (ids: readonly string[]): void => {
        this.viewportPins = new Set(ids.flatMap(id => {
            const canonical = this.resolveRowId(id)
            return canonical ? [canonical] : []
        }))
    }

    readonly getRowSnapshot = (alias: string): TimelineRowSnapshot | null => {
        const id = this.resolveRowId(alias)
        const payload = id ? this.payloads.get(id) : undefined
        const row = id ? this.known.get(id) : undefined
        if (!payload?.complete || !row) return null
        const content = payload.projection.message.content
        const text = typeof content === 'string' ? content : content?.flatMap(part => {
            return 'text' in part && typeof part.text === 'string' ? [part.text] : []
        }).join('\n\n') ?? ''
        return { role: row.role, text }
    }

    getRows(): readonly TimelineRow[] { return this.rows }

    // A live block can change role or move to another response as its phase,
    // parent tool or neighbors arrive. Only retain cached fragments that the
    // current source window has not replaced.
    private reconcileWindow(incoming: readonly MaterializedTimelineRow[], locators?: ReadonlyMap<string, TimelineHistoryLocator>, grouping?: ToolGroupingPreferences, hiddenBlockKeys?: ReadonlySet<string>): void {
        const owner = new Map<string, MaterializedTimelineRow | null>()
        const represented = new Set<string>()
        const candidates = new Set(this.rows.filter(row => row.current).map(row => row.id))
        // Intentionally hidden work must leave its cached row when a round
        // finishes. A block merely outside the loaded page keeps its place.
        for (const key of hiddenBlockKeys ?? []) {
            owner.set(key, null)
            const previous = this.aliases.get(key)
            if (previous) candidates.add(previous)
        }
        const claim = (block: ChatBlock, source: MaterializedTimelineRow | null) => {
            const key = `${block.kind}:${block.id}`
            owner.set(key, source)
            const previous = this.aliases.get(key)
            if (previous) candidates.add(previous)
            if (block.kind === 'tool-call') for (const child of block.children) claim(child, null)
        }
        for (const source of incoming) {
            for (const alias of source.sourceIds) represented.add(alias)
            for (const block of flattenGroups(source.blocks)) claim(block, source)
        }
        for (const id of candidates) {
            const row = this.known.get(id)
            if (!row) continue
            const payload = this.payloads.get(id)
            const retainedOwner = [id, ...row.requiredKeys].map(key => owner.get(key))
                .find(source => source && canShareRow(row, source))
            const moved = new Set<string>()
            for (const key of row.requiredKeys) {
                const next = owner.get(key)
                const bare = key.slice(key.indexOf(':') + 1)
                const previousLocator = row.locators.get(bare)
                const rawId = previousLocator?.kind === 'runner' ? previousLocator.targetMessageId
                    : previousLocator ? `native:${previousLocator.itemId}` : undefined
                if (next !== undefined ? next !== retainedOwner : rawId && represented.has(rawId) && locators?.has(rawId)) moved.add(key)
            }
            if (!moved.size) continue
            for (const key of moved) {
                row.requiredKeys.delete(key)
                for (const alias of [key, key.slice(key.indexOf(':') + 1)]) {
                    row.sourceIds.delete(alias)
                    row.locators.delete(alias)
                    if (this.aliases.get(alias) === id) this.aliases.delete(alias)
                }
            }
            row.sourceOrder = row.sourceOrder.filter(key => !moved.has(key))
            const retainedAliases = new Set(retainedOwner?.sourceIds)
            for (const alias of row.sourceIds) {
                if (!represented.has(alias) || retainedAliases.has(alias)) continue
                row.sourceIds.delete(alias)
                row.locators.delete(alias)
                if (this.aliases.get(alias) === id) this.aliases.delete(alias)
            }
            if (!row.requiredKeys.size) {
                this.known.delete(id)
                this.payloads.delete(id)
                this.order = this.order.filter(candidate => candidate !== id)
                for (const alias of [id, ...row.sourceIds]) if (this.aliases.get(alias) === id) this.aliases.delete(alias)
            } else if (payload) {
                const kept = flattenGroups(payload.blocks).filter(block => !moved.has(`${block.kind}:${block.id}`))
                if (!kept.length) { this.payloads.delete(id); continue }
                const blocks = buildVisibleChatBlocks(kept, {
                    ...grouping, hasMoreMessages: false, toolGroupsCollapsed: this.toolGroupsCollapsed,
                    insideAssistantRow: row.role === 'assistant',
                })
                const message = payload.project(id, blocks)
                this.payloads.set(id, { ...payload, blocks, projection: { message }, bytes: undefined,
                    complete: kept.length === row.requiredKeys.size })
            }
        }
    }

    update(
        incoming: readonly MaterializedTimelineRow[],
        locators?: ReadonlyMap<string, TimelineHistoryLocator>,
        toolGroupsCollapsed?: boolean,
        continuousDirection?: HistoryDirection,
        grouping?: ToolGroupingPreferences,
        hiddenBlockKeys?: ReadonlySet<string>,
    ): TimelineProjection[] {
        const locatableAliases = incoming.flatMap(source => source.sourceIds.filter(alias => locators?.has(alias)))
        const hasKnownHistory = [...this.known.values()].some(row => row.locators.size > 0)
        const overlapsKnownHistory = locatableAliases.some(alias => {
            const id = this.aliases.get(alias)
            return id !== undefined && this.known.get(id)?.locators.has(alias)
        })
        const disjointHistory = hasKnownHistory && locatableAliases.length > 0 && !overlapsKnownHistory
        if (disjointHistory && continuousDirection === undefined) {
            // A seek or latest reset can replace the entire source window.
            // Without explicit gap rows, retaining the old segment would imply
            // that its unread intervening history was chronologically adjacent.
            // Only durable history aliases establish overlap: a pending request
            // shared by both windows is not evidence of a contiguous page.
            this.known.clear()
            this.aliases.clear()
            this.payloads.clear()
            this.viewportPins.clear()
            this.order = []
            this.rows = []
            this.clock = 0
            this.ordinal = 0
        }
        this.reconcileWindow(incoming, locators, grouping, hiddenBlockKeys)
        const current: string[] = []
        const pinned = new Set<string>()
        for (const source of incoming) {
            const matches = [...new Set(source.sourceIds.flatMap(alias => {
                const id = this.aliases.get(alias)
                const known = id ? this.known.get(id) : undefined
                return known && !pinned.has(known.id) && canShareRow(known, source) ? [known.id] : []
            }))].sort((a, b) => this.known.get(a)!.ordinal - this.known.get(b)!.ordinal)
            let row = matches.length ? this.known.get(matches[0])! : undefined
            if (!row) {
                const base = source.sourceIds[0] ?? `timeline:${this.ordinal}`
                let id = base
                while (this.known.has(id)) id = `${base}~${++this.ordinal}`
                row = { id, role: source.role, groupingKey: source.groupingKey, sourceIds: new Set(), requiredKeys: new Set(), sourceOrder: [], locators: new Map(), createdAt: source.createdAt, ordinal: this.ordinal++, transient: source.transient }
                this.known.set(id, row)
                this.aliases.set(id, id)
            }
            row.groupingKey = source.groupingKey
            // A later contiguous materialization may prove that two previously
            // disconnected fragments belong to one response. The first known
            // identity wins and all old aliases continue to resolve.
            row.sourceOrder = mergeOrderedKeys(row.sourceOrder, atomicKeys(source.blocks))
            const mergedPayloads: CachedProjection[] = []
            for (const mergedId of matches.slice(1)) {
                const merged = this.known.get(mergedId)!
                const payload = this.payloads.get(mergedId)
                if (payload) mergedPayloads.push(payload)
                for (const alias of merged.sourceIds) { row.sourceIds.add(alias); this.aliases.set(alias, row.id) }
                for (const key of merged.requiredKeys) row.requiredKeys.add(key)
                row.sourceOrder = mergeOrderedKeys(row.sourceOrder, merged.sourceOrder, true)
                for (const [key, locator] of merged.locators) row.locators.set(key, locator)
                this.aliases.set(mergedId, row.id)
                this.known.delete(mergedId)
                this.payloads.delete(mergedId)
                this.order = this.order.filter(id => id !== mergedId)
            }
            for (const alias of source.sourceIds) {
                row.sourceIds.add(alias)
                this.aliases.set(alias, row.id)
                row.locator ??= locators?.get(alias)
                const locator = locators?.get(alias)
                if (locator) row.locators.set(alias, locator)
            }
            if (source.role !== 'assistant') { row.requiredKeys.clear(); row.sourceOrder = atomicKeys(source.blocks) }
            for (const key of atomicKeys(source.blocks)) row.requiredKeys.add(key)
            row.createdAt = Math.min(row.createdAt, source.createdAt)
            row.transient = source.transient
            if (!pinned.has(row.id)) current.push(row.id)
            pinned.add(row.id)
            const previous = this.payloads.get(row.id)
            if (previous && mergedPayloads.length === 0 && previous.metadataKey === source.metadataKey && sameBlocks(source.blocks, previous.blocks)) {
                previous.touched = ++this.clock
            } else {
                let blocks = previous?.blocks ?? []
                for (const merged of mergedPayloads) blocks = mergeRowBlocks(blocks, merged.blocks, row.sourceOrder, source.toolGroupsCollapsed, grouping)
                blocks = source.role === 'assistant' ? mergeRowBlocks(blocks, source.blocks, row.sourceOrder, source.toolGroupsCollapsed, grouping) : source.blocks
                const projection = previous && previous.metadataKey === source.metadataKey && sameBlocks(blocks, previous.blocks)
                    ? previous.projection
                    : { message: source.project(row.id, blocks, previous?.projection.message ?? mergedPayloads[0]?.projection.message) }
                const available = new Set(atomicKeys(blocks))
                const complete = [...row.requiredKeys].every(key => available.has(key))
                this.payloads.set(row.id, { blocks, metadataKey: source.metadataKey, projection, touched: ++this.clock, complete, project: source.project })
            }
        }

        if (toolGroupsCollapsed !== undefined && this.toolGroupsCollapsed !== toolGroupsCollapsed) {
            for (const [id, payload] of this.payloads) {
                if (pinned.has(id) || this.known.get(id)?.role !== 'assistant') continue
                const previousGroups = payload.blocks.filter(block => block.kind === 'tool-group')
                const flat = flattenGroups(payload.blocks)
                const blocks = buildVisibleChatBlocks(flat, {
                    hasMoreMessages: previousGroups[0]?.needsOlderHistory ?? false,
                    previousGroups,
                    ...grouping,
                    toolGroupsCollapsed,
                })
                if (sameBlocks(blocks, payload.blocks)) continue
                const message = payload.project(id, blocks, payload.projection.message)
                payload.blocks = blocks
                payload.projection = { message }
                payload.bytes = undefined
            }
        }
        this.toolGroupsCollapsed = toolGroupsCollapsed

        for (const [id, row] of this.known) {
            if (!row.transient || pinned.has(id)) continue
            this.known.delete(id)
            this.payloads.delete(id)
            this.order = this.order.filter(candidate => candidate !== id)
            for (const [alias, target] of this.aliases) if (target === id) this.aliases.delete(alias)
        }

        if (disjointHistory && continuousDirection) {
            const knownOrder = new Set(this.order)
            const hasLocator = (id: string) => Boolean(this.known.get(id)?.locators.size)
            const incomingHistory = current.filter(id => !knownOrder.has(id) && hasLocator(id))
            // A raw cursor can cross a gap with no rendered aliases. Keep
            // server order, independently of timestamps or transient neighbors.
            const boundary = continuousDirection === 'older'
                ? Math.max(0, this.order.findIndex(hasLocator))
                : this.order.findLastIndex(hasLocator) + 1
            this.order.splice(boundary, 0, ...incomingHistory)
        }

        // A delivery acknowledgement or a history refresh can reorder rows
        // already on screen. Use the reducer's order in their existing slots,
        // keeping off-window history and stable row identities in place.
        const indexed = new Set(this.order)
        reorderShared(this.order, indexed, pinned)

        // Place new rows beside their observed neighbors.
        for (let index = 0; index < current.length; index++) {
            const id = current[index]
            if (indexed.has(id)) continue
            const following = current.slice(index + 1).find(candidate => indexed.has(candidate))
            const preceding = current.slice(0, index).findLast(candidate => indexed.has(candidate))
            if (following) this.order.splice(this.order.indexOf(following), 0, id)
            else if (preceding) this.order.splice(this.order.indexOf(preceding) + 1, 0, id)
            else {
                const at = this.order.findIndex(candidate => this.known.get(candidate)!.createdAt > this.known.get(id)!.createdAt)
                this.order.splice(at < 0 ? this.order.length : at, 0, id)
            }
            indexed.add(id)
        }

        // The active bounded reducer window is pinned. Finished projections
        // outside it use a byte budget; eviction releases block/artifact refs.
        let retainedBytes = 0
        const retained = [...this.payloads.entries()].filter(([id]) => !pinned.has(id) && !this.viewportPins.has(id)).sort((a, b) => b[1].touched - a[1].touched)
        for (const [id, payload] of retained) {
            // Only evictable rows consume the retention budget. Avoid serializing
            // both the previous and growing live message on every text delta.
            payload.bytes ??= JSON.stringify(payload.projection.message).length * 2
            retainedBytes += payload.bytes
            if (retainedBytes > this.retainedPayloadBytes) this.payloads.delete(id)
        }
        this.rows = this.order.map(id => {
            const row = this.known.get(id)!
            const payload = this.payloads.get(id)
            const available = new Set(atomicKeys(payload?.blocks ?? []))
            const missing = [...row.requiredKeys].find(key => !available.has(key))
            const locator = missing ? row.locators.get(missing) ?? row.locators.get(missing.slice(missing.indexOf(':') + 1)) ?? row.locator : row.locator
            return { id, role: row.role, sourceIds: [...row.sourceIds], createdAt: row.createdAt, resident: payload?.complete === true, current: pinned.has(id), locator }
        })
        return this.order.flatMap(id => {
            const payload = this.payloads.get(id)
            return payload?.complete ? [payload.projection] : []
        })
    }
}

/** Stable callback; changed row metadata creates a new immutable projection. */
export function convertTimelineProjection(source: TimelineProjection): ThreadMessageLike { return source.message }
