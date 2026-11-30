import { Buffer } from 'node:buffer'

// A connector exposes one locally selected daemon. Channel IDs only have
// meaning on the authenticated Socket.IO connection that opened them.
export type RelayRegistration = { label: string; socketKey: string; platform?: 'windows' | 'macos' | 'linux' }
export type RelayRegistrationResult = { endpointId: string; active: boolean } | { error: string }
export type RelayChunk = { id: string; data: Uint8Array | ArrayBuffer; final: boolean }
type DataEvent = (chunk: RelayChunk, received: (ok: boolean) => void) => void
type CloseEvent = (id: string, payloadLimit?: boolean) => void

export interface DesktopRelayClientEvents {
    'desktop-relay-register': (info: RelayRegistration, ack: (result: RelayRegistrationResult) => void) => void
    'desktop-relay-data': DataEvent
    'desktop-relay-close': CloseEvent
}

export interface DesktopRelayServerEvents {
    'desktop-relay-open': (id: string, maxPayload: number, ack: (ok: boolean) => void) => void
    'desktop-relay-data': DataEvent
    'desktop-relay-close': CloseEvent
}

export const RELAY_MAX_CHANNELS = 64
export const RELAY_MAX_MESSAGE = 256 * 1024 * 1024
export const RELAY_ACK_TIMEOUT = 15_000
const CHUNK_BYTES = 1024 * 1024

// Large thread/read responses can exceed Engine.IO's single-packet limit.
// Bound total in-flight bytes and packets across all channels on this socket.
export class RelayBudget {
    private bytes = 0
    private packets = 0

    reserve(bytes: number): boolean {
        if (this.bytes + bytes > RELAY_MAX_MESSAGE || this.packets >= 4096) return false
        this.bytes += bytes
        this.packets++
        return true
    }

    release(bytes: number): void {
        this.bytes -= bytes
        this.packets--
    }
}

export class RelayChannel {
    private parts: Buffer[] = []
    private bytes = 0
    private closed = false

    constructor(readonly id: string, private budget: RelayBudget, private receiveLimit: number) {}

    send(message: Buffer, emit: DataEvent, done: (ok: boolean) => void): void {
        if (this.closed || message.length > RELAY_MAX_MESSAGE || !this.budget.reserve(message.length)) {
            done(false)
            return
        }
        let remaining = Math.max(1, Math.ceil(message.length / CHUNK_BYTES))
        let success = true
        const received = (ok: boolean) => {
            if (!ok) success = false
            if (--remaining === 0) {
                this.budget.release(message.length)
                done(success && !this.closed)
            }
        }
        for (let offset = 0; offset < Math.max(1, message.length); offset += CHUNK_BYTES) {
            const end = offset + CHUNK_BYTES
            emit({ id: this.id, data: message.subarray(offset, end), final: end >= message.length }, received)
        }
    }

    receive(chunk: RelayChunk): Buffer | undefined {
        if (this.closed || typeof chunk.final !== 'boolean' ||
            !(chunk.data instanceof Uint8Array || chunk.data instanceof ArrayBuffer)) {
            throw new Error('Invalid Desktop relay frame')
        }
        const part = chunk.data instanceof ArrayBuffer ? Buffer.from(chunk.data)
            : Buffer.from(chunk.data.buffer, chunk.data.byteOffset, chunk.data.byteLength)
        if (part.length > CHUNK_BYTES || (!chunk.final && part.length !== CHUNK_BYTES)
            || this.bytes + part.length > this.receiveLimit || !this.budget.reserve(part.length)) {
            throw new Error('Desktop relay payload limit exceeded')
        }
        this.parts.push(part)
        this.bytes += part.length
        if (!chunk.final) return
        const message = this.parts.length === 1 ? part : Buffer.concat(this.parts, this.bytes)
        this.clear()
        return message
    }

    private clear(): void {
        for (const part of this.parts) this.budget.release(part.length)
        this.parts = []
        this.bytes = 0
    }

    close(): void {
        this.closed = true
        this.clear()
    }
}
