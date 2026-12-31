import { createHash, randomUUID } from 'node:crypto'
import { windowPermissionEvent } from '../web/permissionWindow'
import type { SyncEvent } from '../sync/syncEngine'
import type { VisibilityState } from '../visibility/visibilityTracker'
import type { VisibilityTracker } from '../visibility/visibilityTracker'

export type SSESubscription = {
    id: string
    namespace: string
    all: boolean
    stateOnly: boolean
    sessionId: string | null
    machineId: string | null
}

type SSEPayload = { event: SyncEvent; serialized: string }
type Delivery = SSEPayload & { eventId: string }
type BufferedEvent = SSEPayload & { seq: number; bytes: number; scheduledNotice?: SSEPayload }

// The global list needs a refresh after a scheduled send, even for
// unopened sessions. Keep the existing wire shape without the body.
function scheduledNotice(event: SyncEvent): SSEPayload | undefined {
    if (event.type !== 'message-received' || event.message.scheduledAt == null) return
    const { id, localId, seq, createdAt, scheduledAt } = event.message
    const notice: SyncEvent = {
        type: 'message-received',
        namespace: event.namespace,
        sessionId: event.sessionId,
        message: { id, localId, seq, createdAt, scheduledAt, content: null }
    }
    return { event: notice, serialized: JSON.stringify(notice) }
}

type SSEConnection = SSESubscription & {
    send: (event: SyncEvent, eventId?: string, serializedEvent?: string) => void | Promise<void>
    sendHeartbeat: () => void | Promise<void>
    close?: () => void
    sendBatch?: (events: Delivery[]) => Promise<void>
    writing: boolean
    pendingCount: number
    pendingBytes: number
    pending: Delivery[]
}

export type SSEResumeResult = {
    /** 'ok': `replay` holds every missed event; client may skip its resync. */
    resume: 'ok' | 'gap'
    replay: Delivery[]
}

/** How many broadcast events are kept for reconnect replay. */
const EVENT_BUFFER_CAPACITY = 2048
const MAX_PENDING_EVENTS = 4096
const MAX_PENDING_BYTES = 4 * 1024 * 1024
/**
 * Byte budget for the replay buffer (sum of JSON-encoded events). Bounds
 * memory when large message payloads flow; evicting early just means older
 * cursors resync via REST like they always did.
 */
const EVENT_BUFFER_MAX_BYTES = 2 * 1024 * 1024

export class SSEManager {
    private readonly connections: Map<string, SSEConnection> = new Map()
    private heartbeatTimer: NodeJS.Timeout | null = null
    private readonly heartbeatMs: number
    private readonly visibilityTracker: VisibilityTracker
    /**
     * Replay ring buffer. Event ids are `${epoch}:${seq}:${nsTag}`: the epoch
     * is per-process so a cursor from before a hub restart can never match a
     * fresh buffer, seq grows monotonically within the process, and nsTag
     * binds the cursor to the namespace it was issued under - a client whose
     * token swap changed its namespace must NOT resume from the old cursor
     * (its verdict would skip the resync the new namespace needs), even
     * though replay filtering alone would never leak foreign events.
     */
    private readonly epoch = randomUUID().slice(0, 8)
    private nextSeq = 1
    private readonly eventBuffer: BufferedEvent[] = []
    private eventBufferBytes = 0
    private readonly namespaceTags = new Map<string, string>()

    constructor(heartbeatMs = 30_000, visibilityTracker: VisibilityTracker) {
        this.heartbeatMs = heartbeatMs
        this.visibilityTracker = visibilityTracker
    }

    subscribe(options: {
        id: string
        namespace: string
        all?: boolean
        stateOnly?: boolean
        sessionId?: string | null
        machineId?: string | null
        visibility?: VisibilityState
        /** Last event id the client saw; enables replay instead of resync. */
        resumeFrom?: string | null
        /** Hold live traffic until the caller writes the handshake and calls drainPending. */
        bufferUntilReady?: boolean
        sendBatch?: SSEConnection['sendBatch']
        send: (event: SyncEvent, eventId?: string, serializedEvent?: string) => void | Promise<void>
        sendHeartbeat: () => void | Promise<void>
        close?: () => void
    }): SSESubscription & SSEResumeResult {
        const subscription: SSEConnection = {
            id: options.id,
            namespace: options.namespace,
            all: Boolean(options.all),
            stateOnly: Boolean(options.all && options.stateOnly && !options.sessionId && !options.machineId),
            sessionId: options.sessionId ?? null,
            machineId: options.machineId ?? null,
            send: options.send,
            sendHeartbeat: options.sendHeartbeat,
            close: options.close,
            sendBatch: options.sendBatch,
            writing: Boolean(options.bufferUntilReady),
            pendingCount: 0,
            pendingBytes: 0,
            pending: []
        }

        const { resume, replay } = this.resolveResume(subscription, options.resumeFrom ?? null)
        if (replay.length > 0) {
            // Live broadcasts must not overtake the replay the caller is about
            // to write; queue them until drainPending.
            subscription.writing = true
        }

        this.connections.set(subscription.id, subscription)
        this.visibilityTracker.registerConnection(
            subscription.id,
            subscription.namespace,
            options.visibility ?? 'hidden'
        )
        this.ensureHeartbeat()
        return {
            id: subscription.id,
            namespace: subscription.namespace,
            all: subscription.all,
            stateOnly: subscription.stateOnly,
            sessionId: subscription.sessionId,
            machineId: subscription.machineId,
            resume,
            replay
        }
    }

    /** Finish the handshake/replay before releasing buffered live traffic. */
    async drainPending(id: string): Promise<void> {
        const connection = this.connections.get(id)
        if (connection) await this.flush(connection)
    }

    // Only one broadcast write can block on a client. Events arriving during
    // that write stay in a bounded queue instead of spawning more writes.
    private async flush(connection: SSEConnection): Promise<void> {
        connection.writing = true
        try {
            while (connection.pending.length && this.connections.get(connection.id) === connection) {
                const batch = connection.pending
                const bytes = connection.pendingBytes
                connection.pending = []
                if (connection.sendBatch && batch.length > 1) {
                    await connection.sendBatch(batch)
                } else {
                    for (const item of batch) {
                        if (this.connections.get(connection.id) !== connection) return
                        const sent = connection.send(item.event, item.eventId, item.serialized)
                        if (sent) await sent
                    }
                }
                connection.pendingCount -= batch.length
                connection.pendingBytes -= bytes
            }
        } catch {
            this.disconnect(connection)
        } finally {
            connection.writing = false
        }
    }

    private disconnect(connection: SSEConnection): void {
        if (this.connections.get(connection.id) !== connection) return
        this.unsubscribe(connection.id)
        connection.close?.()
    }

    private namespaceTag(namespace: string): string {
        const cached = this.namespaceTags.get(namespace)
        if (cached) {
            return cached
        }
        const tag = createHash('sha256').update(`${this.epoch}|${namespace}`).digest('hex').slice(0, 8)
        this.namespaceTags.set(namespace, tag)
        return tag
    }

    private eventIdFor(seq: number, namespace: string): string {
        return `${this.epoch}:${seq}:${this.namespaceTag(namespace)}`
    }

    private resolveResume(connection: SSEConnection, resumeFrom: string | null): SSEResumeResult {
        if (!resumeFrom) {
            return { resume: 'gap', replay: [] }
        }
        const parts = resumeFrom.split(':')
        if (parts.length !== 3 || parts[0] !== this.epoch) {
            return { resume: 'gap', replay: [] }
        }
        if (parts[2] !== this.namespaceTag(connection.namespace)) {
            // Cursor was issued under a different namespace (token swap on the
            // same hub): its position says nothing about what THIS namespace
            // has missed, so force the full resync.
            return { resume: 'gap', replay: [] }
        }
        const seq = Number(parts[1])
        if (!Number.isSafeInteger(seq) || seq < 1 || seq >= this.nextSeq) {
            return { resume: 'gap', replay: [] }
        }
        const oldestBuffered = this.eventBuffer[0]?.seq ?? this.nextSeq
        if (seq < oldestBuffered - 1) {
            // Events between the cursor and the buffer were evicted.
            return { resume: 'gap', replay: [] }
        }
        const replay: Delivery[] = []
        for (const entry of this.eventBuffer) {
            if (entry.seq <= seq) continue
            const payload = this.selectPayload(connection, entry)
            if (payload) {
                replay.push({
                    event: payload.event,
                    eventId: this.eventIdFor(entry.seq, connection.namespace),
                    serialized: payload.serialized
                })
            }
        }
        return { resume: 'ok', replay }
    }

    private selectPayload(connection: SSEConnection, entry: BufferedEvent): SSEPayload | undefined {
        if (!this.shouldSend(connection, entry.event)) return
        if (connection.stateOnly && entry.event.type === 'message-received') {
            return entry.scheduledNotice
        }
        return entry
    }

    private recordEvent(event: SyncEvent): BufferedEvent {
        const serialized = JSON.stringify(event)
        const notice = scheduledNotice(event)
        const bytes = Buffer.byteLength(serialized) + (notice ? Buffer.byteLength(notice.serialized) : 0)
        const entry = { seq: this.nextSeq++, event, serialized, bytes, scheduledNotice: notice }
        this.eventBuffer.push(entry)
        this.eventBufferBytes += bytes
        while (
            this.eventBuffer.length > EVENT_BUFFER_CAPACITY
            || (this.eventBufferBytes > EVENT_BUFFER_MAX_BYTES && this.eventBuffer.length > 1)
        ) {
            const evicted = this.eventBuffer.shift()
            if (evicted) {
                this.eventBufferBytes -= evicted.bytes
            }
        }
        return entry
    }

    unsubscribe(id: string): void {
        this.connections.delete(id)
        this.visibilityTracker.removeConnection(id)
        if (this.connections.size === 0) {
            this.stopHeartbeat()
        }
    }

    hasSubscription(id: string): boolean {
        return this.connections.has(id)
    }

    async sendToast(namespace: string, event: Extract<SyncEvent, { type: 'toast' }>): Promise<number> {
        let serialized: string | undefined
        const deliveries: Array<Promise<{ id: string; ok: boolean }>> = []
        for (const connection of this.connections.values()) {
            if (connection.namespace !== namespace) {
                continue
            }
            if (!this.visibilityTracker.isVisibleConnection(connection.id)) {
                continue
            }

            serialized ??= JSON.stringify(event)
            deliveries.push(
                Promise.resolve(connection.send(event, undefined, serialized))
                    .then(() => ({ id: connection.id, ok: true }))
                    .catch(() => ({ id: connection.id, ok: false }))
            )
        }

        if (deliveries.length === 0) {
            return 0
        }

        const results = await Promise.all(deliveries)
        let successCount = 0
        for (const result of results) {
            if (result.ok) {
                successCount += 1
                continue
            }
            this.unsubscribe(result.id)
        }

        return successCount
    }

    broadcast(incoming: SyncEvent): void {
        const entry = this.recordEvent(windowPermissionEvent(incoming))
        for (const connection of this.connections.values()) {
            const payload = this.selectPayload(connection, entry)
            if (!payload) continue
            const { event, serialized } = payload
            const bytes = Buffer.byteLength(serialized)
            if (connection.pendingCount >= MAX_PENDING_EVENTS || connection.pendingBytes + bytes > MAX_PENDING_BYTES) {
                // The browser resumes from its last *received* id. If the ring
                // no longer covers it, the normal gap verdict requests REST.
                this.disconnect(connection)
                continue
            }
            const eventId = this.eventIdFor(entry.seq, connection.namespace)
            connection.pending.push({ event, eventId, serialized })
            connection.pendingCount++
            connection.pendingBytes += bytes
            if (!connection.writing) void this.flush(connection)
        }
    }

    stop(): void {
        this.stopHeartbeat()
        for (const id of this.connections.keys()) {
            this.visibilityTracker.removeConnection(id)
        }
        this.connections.clear()
    }

    private ensureHeartbeat(): void {
        if (this.heartbeatTimer || this.heartbeatMs <= 0) {
            return
        }

        this.heartbeatTimer = setInterval(() => {
            for (const connection of this.connections.values()) {
                if (connection.writing) continue
                // A stalled idle client must not accumulate heartbeat writes.
                connection.writing = true
                void Promise.resolve().then(() => connection.sendHeartbeat()).then(
                    () => this.flush(connection),
                    () => this.disconnect(connection)
                )
            }
        }, this.heartbeatMs)
    }

    private stopHeartbeat(): void {
        if (!this.heartbeatTimer) {
            return
        }

        clearInterval(this.heartbeatTimer)
        this.heartbeatTimer = null
    }

    private shouldSend(connection: SSEConnection, event: SyncEvent): boolean {
        if (event.type !== 'connection-changed') {
            const eventNamespace = event.namespace
            if (!eventNamespace || eventNamespace !== connection.namespace) {
                return false
            }
        }

        if (event.type === 'message-received' || event.type === 'scheduled-matured') {
            return connection.all || connection.sessionId === event.sessionId
        }

        if (event.type === 'connection-changed') {
            return true
        }

        if (connection.all) {
            return true
        }

        if ('sessionId' in event && connection.sessionId === event.sessionId) {
            return true
        }

        if ('machineId' in event && connection.machineId === event.machineId) {
            return true
        }

        return false
    }
}
