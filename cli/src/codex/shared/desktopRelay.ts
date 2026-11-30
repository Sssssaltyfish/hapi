import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { connect } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { io, type Socket } from 'socket.io-client'
import WebSocket, { type RawData } from 'ws'
import {
    RELAY_ACK_TIMEOUT, RELAY_MAX_CHANNELS, RELAY_MAX_MESSAGE, RelayBudget, RelayChannel,
    type DesktopRelayClientEvents, type DesktopRelayServerEvents, type RelayRegistrationResult
} from '@hapi/protocol/codexDesktopRelay'
import { buildSocketIoExtraHeaderOptions } from '@/api/hubExtraHeaders'
import { configuration } from '@/configuration'
import { validateAttachedEndpoint } from './attached'

type RelaySocket = Socket<DesktopRelayServerEvents, DesktopRelayClientEvents>
type LocalChannel = { frames: RelayChannel; ws?: WebSocket }
export type DesktopRelay = {
    endpointId: string
    active: boolean
    close(): void
    closed: Promise<void>
}

async function desktopSocketKey(endpoint: string): Promise<string> {
    let address = endpoint
    // The official control socket can be a symlink to a per-launch path.
    // Manual attachment through its resolved path must elect the same endpoint.
    const home = process.env.CODEX_HOME || join(homedir(), '.codex')
    const control = join(home, 'app-server-control', 'app-server-control.sock')
    if (await validateAttachedEndpoint('unix://' + control).catch(() => undefined) === endpoint) {
        address = 'unix://' + join(await realpath(home), 'app-server-control', 'app-server-control.sock')
    }
    return createHash('sha256').update(address).digest('hex')
}

function messageBuffer(raw: RawData | string): Buffer {
    if (typeof raw === 'string') return Buffer.from(raw)
    return Array.isArray(raw) ? Buffer.concat(raw) : raw instanceof ArrayBuffer ? Buffer.from(raw) : raw
}

/** Connect one locally chosen owner-only daemon to the authenticated HAPI hub. */
export async function startDesktopRelay(options: {
    endpoint: string; token: string; machineId: string; label: string; signal?: AbortSignal
}): Promise<DesktopRelay> {
    const endpoint = await validateAttachedEndpoint(options.endpoint)
    const path = endpoint.slice('unix://'.length)
    const platform = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos'
        : process.platform === 'linux' ? 'linux' : undefined
    const info = { label: options.label, socketKey: await desktopSocketKey(endpoint), platform } as const
    options.signal?.throwIfAborted()
    const socket: RelaySocket = io(`${configuration.apiUrl}/cli`, {
        transports: ['websocket'], path: '/socket.io/', autoConnect: false, forceNew: true,
        auth: { token: options.token, clientType: 'machine-scoped', machineId: options.machineId, codexDesktopRelay: true },
        reconnectionDelay: 1000, reconnectionDelayMax: 5000, ...buildSocketIoExtraHeaderOptions()
    })
    const channels = new Map<string, LocalChannel>()
    const budget = new RelayBudget()
    let finish!: () => void
    const closed = new Promise<void>(resolve => { finish = resolve })
    let resolveReady!: (relay: DesktopRelay) => void
    let rejectReady!: (error: Error) => void
    const ready = new Promise<DesktopRelay>((resolve, reject) => { resolveReady = resolve; rejectReady = reject })
    let stopped = false
    let registered = false
    let initial = true
    let epoch = 0
    function remove(id: string): void {
        const channel = channels.get(id)
        if (!channel) return
        channels.delete(id)
        channel.frames.close()
        channel.ws?.terminate()
    }
    function reset(): void {
        epoch++
        registered = false
        // IDs and pending writes belong to the lost Socket.IO generation.
        // Socket.IO normally replays events buffered during a transport loss.
        socket.sendBuffer.length = 0
        for (const id of channels.keys()) remove(id)
    }
    function stop(reason = new Error('Desktop relay closed')): void {
        if (stopped) return
        stopped = true
        reset()
        options.signal?.removeEventListener('abort', abort)
        socket.disconnect()
        rejectReady(reason)
        finish()
    }
    function abort() { stop() }
    function closeChannel(id: string, channel: LocalChannel, payloadLimit = false): void {
        if (channels.get(id) !== channel) return
        if (socket.connected) socket.emit('desktop-relay-close', id, payloadLimit)
        remove(id)
    }
    socket.on('connect', () => {
        const generation = ++epoch
        socket.timeout(RELAY_ACK_TIMEOUT).emit('desktop-relay-register', info, (error: Error | null, result: RelayRegistrationResult) => {
            if (generation !== epoch || stopped) return
            if (error || !result || 'error' in result) {
                stop(new Error(result && 'error' in result ? result.error : 'Hub did not register the Desktop relay'))
                return
            }
            registered = result.active
            initial = false
            resolveReady({ endpointId: result.endpointId, active: registered, close: stop, closed })
            if (!registered) stop()
        })
    })
    socket.on('disconnect', reason => {
        reset()
        if (reason === 'io server disconnect' || initial) stop(new Error('Hub disconnected the Desktop relay'))
    })
    socket.on('connect_error', error => { if (initial || !socket.active) stop(error) })
    socket.on('desktop-relay-close', id => remove(id))
    socket.on('desktop-relay-open', async (id, limit, ack) => {
        if (typeof ack !== 'function') return
        if (!registered || typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id) ||
            channels.has(id) || channels.size >= RELAY_MAX_CHANNELS ||
            !Number.isSafeInteger(limit) || limit < 1 || limit > RELAY_MAX_MESSAGE) {
            ack(false)
            return
        }
        const channel: LocalChannel = { frames: new RelayChannel(id, budget, RELAY_MAX_MESSAGE) }
        channels.set(id, channel)
        try {
            if (await validateAttachedEndpoint(options.endpoint) !== endpoint) throw new Error('Desktop socket changed')
            if (channels.get(id) !== channel) return
            // ws normally parses the Unix pathname out of the URL, which
            // changes paths containing spaces, Unicode, or a colon. Dial the
            // validated file directly; the URL supplies only the upgrade path.
            const ws = channel.ws = new WebSocket('ws+unix:///:/', {
                createConnection: () => connect({ path }),
                headers: { Host: 'localhost' }, handshakeTimeout: 10_000,
                maxPayload: limit, perMessageDeflate: false
            })
            ws.once('open', () => { if (channels.get(id) === channel) ack(true) })
            ws.on('message', raw => {
                if (channels.get(id) !== channel || !socket.connected) return
                const message = messageBuffer(raw)
                if (message.length > limit) return closeChannel(id, channel, true)
                channel.frames.send(message, (chunk, received) => {
                    socket.timeout(RELAY_ACK_TIMEOUT).emit('desktop-relay-data', chunk,
                        (error, ok) => received(!error && ok === true))
                }, ok => { if (!ok) closeChannel(id, channel) })
            })
            ws.on('error', (error: NodeJS.ErrnoException) => closeChannel(id, channel, error.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH'))
            ws.once('close', () => closeChannel(id, channel))
        } catch {
            if (channels.get(id) === channel) {
                ack(false)
                remove(id)
            }
        }
    })
    socket.on('desktop-relay-data', (chunk, ack) => {
        if (typeof ack !== 'function') return
        const channel = channels.get(chunk?.id)
        if (!channel?.ws || channel.ws.readyState !== WebSocket.OPEN) return ack(false)
        try {
            const message = channel.frames.receive(chunk)
            if (!message) return ack(true)
            if (!budget.reserve(message.length)) throw new Error('Desktop relay write limit reached')
            channel.ws.send(message, { binary: false }, error => {
                budget.release(message.length)
                if (channels.get(chunk.id) !== channel) return
                ack(!error)
                if (error) closeChannel(chunk.id, channel)
            })
        } catch {
            ack(false)
            closeChannel(chunk.id, channel)
        }
    })
    options.signal?.addEventListener('abort', abort, { once: true })
    socket.connect()
    return ready
}
