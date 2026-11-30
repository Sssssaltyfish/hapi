import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import {
    RELAY_ACK_TIMEOUT, RELAY_MAX_CHANNELS, RELAY_MAX_MESSAGE,
    RelayBudget, RelayChannel, type RelayChunk
} from '@hapi/protocol/codexDesktopRelay'
import type { CliSocketWithData } from '../socket/socketTypes'
import type { NativeRegistry } from './registry'
import { NativeService } from './service'
import { NativeConnection, type NativeSocket } from './transport'

class DesktopSocket extends EventEmitter implements NativeSocket {
    readyState = 0
    private readonly frames: RelayChannel

    constructor(readonly id: string, private socket: CliSocketWithData, budget: RelayBudget,
        private maxPayload: number, private remove: () => void) {
        super()
        this.frames = new RelayChannel(id, budget, maxPayload)
        // NativeConnection installs its listeners synchronously after construction.
        queueMicrotask(() => this.open())
    }

    private open(): void {
        if (this.readyState !== 0) return
        if (!this.socket.connected) return this.finish()
        this.socket.timeout(RELAY_ACK_TIMEOUT).emit('desktop-relay-open', this.id, this.maxPayload, (error, ok) => {
            if (this.readyState !== 0) return
            if (error || ok !== true) return this.terminate()
            this.readyState = 1
            this.emit('open')
        })
    }

    send(text: string, callback?: (error?: Error) => void): void {
        if (this.readyState !== 1 || !this.socket.connected) {
            callback?.(new Error('Desktop relay disconnected'))
            this.terminate()
            return
        }
        this.frames.send(Buffer.from(text), (chunk, received) => {
            this.socket.timeout(RELAY_ACK_TIMEOUT).emit('desktop-relay-data', chunk,
                (error, ok) => received(!error && ok === true))
        }, ok => {
            if (ok) callback?.()
            else {
                callback?.(new Error('Desktop relay write failed'))
                this.terminate()
            }
        })
    }

    receive(chunk: RelayChunk): void {
        if (this.readyState !== 1) throw new Error('Desktop relay channel unavailable')
        const message = this.frames.receive(chunk)
        if (message) this.emit('message', message)
    }

    terminate(): void {
        if (this.readyState === 3) return
        if (this.socket.connected) this.socket.emit('desktop-relay-close', this.id)
        this.finish()
    }

    finish(payloadLimit = false): void {
        if (this.readyState === 3) return
        this.readyState = 3
        this.remove()
        this.frames.close()
        if (payloadLimit) {
            this.emit('error', Object.assign(new Error('Desktop relay payload limit'), { code: 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH' }))
        }
        this.emit('close')
    }
}

/** Called only for a dedicated /cli socket after the machine/namespace access check. */
export function registerDesktopRelaySocket(socket: CliSocketWithData, namespace: string, machineId: string, registry: NativeRegistry): void {
    const channels = new Map<string, DesktopSocket>()
    const budget = new RelayBudget()
    let unregister: (() => void) | undefined
    socket.once('disconnect', () => {
        for (const channel of channels.values()) channel.finish()
        unregister?.()
    })
    socket.once('desktop-relay-register', async (info, ack) => {
        if (typeof ack !== 'function') {
            socket.disconnect(true)
            return
        }
        if (!info || typeof info.socketKey !== 'string' || !/^[0-9a-f]{64}$/.test(info.socketKey)
            || typeof info.label !== 'string' || !info.label.trim() || info.label.length > 128
            || (info.platform !== undefined && !['windows', 'macos', 'linux'].includes(info.platform))) {
            ack({ error: 'Invalid Desktop relay registration' })
            return
        }
        try {
            const result = await registry.registerDesktopRelay(namespace, machineId, info.label, config =>
                new NativeService(config, (limit = 0) => new NativeConnection(config.endpoint!, undefined, limit, () => {
                    if (!socket.connected) throw new Error('Desktop relay disconnected')
                    if (channels.size >= RELAY_MAX_CHANNELS) throw new Error('Desktop relay channel limit reached')
                    const id = randomUUID()
                    const channel = new DesktopSocket(id, socket, budget, Math.min(limit || RELAY_MAX_MESSAGE, RELAY_MAX_MESSAGE),
                        () => channels.delete(id))
                    channels.set(id, channel)
                    return channel
                })), info.socketKey, info.platform)
            if (!socket.connected) {
                result.unregister()
                return
            }
            unregister = result.unregister
            ack({ endpointId: result.endpointId, active: result.active })
        } catch (error) {
            ack({ error: error instanceof Error ? error.message : 'Desktop relay registration failed' })
        }
    })
    socket.on('desktop-relay-data', (chunk, ack) => {
        const channel = channels.get(chunk?.id)
        if (typeof ack !== 'function' || !channel) return
        try {
            channel.receive(chunk)
            ack(true)
        } catch {
            ack(false)
            channel.terminate()
        }
    })
    socket.on('desktop-relay-close', (id, payloadLimit) => channels.get(id)?.finish(payloadLimit === true))
}
