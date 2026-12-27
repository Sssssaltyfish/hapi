import WebSocket, { type RawData } from 'ws'

export type NativeRecord = Record<string, unknown>
export type NativeEvent = { method: string; params?: unknown }
export type NativeRequest = NativeEvent & { id: string | number }
export type NativeReplyResult = { resolved: true; alreadyResolved: boolean }
export interface NativeSocket {
    readonly readyState: number
    once(event: 'open', listener: () => void): unknown
    once(event: 'error', listener: (error: Error) => void): unknown
    on(event: 'message', listener: (raw: RawData | string) => void): unknown
    on(event: 'close', listener: () => void): unknown
    on(event: 'error', listener: (error: Error) => void): unknown
    send(message: string, callback?: (error?: Error) => void): void
    terminate(): void
}
export const NATIVE_PAYLOAD_LIMIT_ERROR = 'Native response exceeded the WebSocket payload limit'
export const NATIVE_REQUEST_LIMIT = 64
/** A daemon error response to an RPC on an already initialized socket. */
export class NativeRpcError extends Error {}
export const record = (value: unknown): NativeRecord =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
        ? (value as NativeRecord)
        : {}
export const text = (value: unknown): string | undefined =>
    typeof value === 'string' && value.length > 0 ? value : undefined

function messageBytes(raw: RawData | string): number {
    if (typeof raw === 'string') return Buffer.byteLength(raw)
    if (Array.isArray(raw)) return raw.reduce((bytes, fragment) => bytes + fragment.byteLength, 0)
    return raw.byteLength
}

// Codex accepts messages larger than its 16 MiB WebSocket frame limit.
// Queue all fragments together so another RPC cannot interrupt the text message.
const frameBytes = 4 * 1024 * 1024
function sendMessage(socket: NativeSocket, message: string, callback: (error?: Error) => void) {
    if (!(socket instanceof WebSocket) || Buffer.byteLength(message) <= frameBytes) {
        socket.send(message, callback)
        return
    }
    const bytes = Buffer.from(message)
    for (let offset = 0; offset < bytes.length; offset += frameBytes) {
        const fin = offset + frameBytes >= bytes.length
        socket.send(bytes.subarray(offset, offset + frameBytes), { binary: false, fin }, fin ? callback : undefined)
    }
}

/** A detachable client of an existing daemon. Never launches Codex or persists history. */
export class NativeConnection {
    private socket?: NativeSocket
    private ready?: Promise<void>
    private rejectReady?: (error: Error) => void
    private sequence = 0
    private pending = new Map<
        number,
        {
            resolve(value: unknown): void
            reject(error: Error): void
            timer: ReturnType<typeof setTimeout>
        }
    >()
    readonly requests = new Map<string, NativeRequest>()
    private resolvedRequests = new Map<string, string>()
    private pendingReplies = new Map<string, {
        resolve(value: NativeReplyResult): void
        reject(error: Error): void
        timer: ReturnType<typeof setTimeout>
    }>()
    readonly listeners = new Set<(event: NativeEvent) => void>()
    private disposed = false
    initialization: NativeRecord = {}
    constructor(
        private endpoint: string,
        private token?: string,
        private maxPayload = 0,
        private openSocket?: () => NativeSocket
    ) {}

    connect(): Promise<void> {
        if (this.disposed) return Promise.reject(new Error('Native connection unavailable'))
        if (this.ready) return this.ready
        this.ready = new Promise<void>((resolve, reject) => {
            this.rejectReady = reject
            const url = this.endpoint.startsWith('unix://')
                ? `ws+unix://${this.endpoint.slice(7)}:/`
                : this.endpoint
            const socket = (this.socket = this.openSocket?.() ?? new WebSocket(url, {
                headers: {
                    Host: 'localhost',
                    ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
                },
                handshakeTimeout: 10_000,
                maxPayload: Math.min(this.maxPayload, 2_147_483_647),
                perMessageDeflate: false,
            }))
            socket.once('error', reject)
            socket.once('open', () => {
                void this.rawRequest('initialize', {
                    clientInfo: { name: 'hapi-native', title: 'HAPI Native', version: '1' },
                    capabilities: { experimentalApi: true },
                }).then((result) => {
                    this.initialization = record(result)
                    socket.send(JSON.stringify({ method: 'initialized' }))
                    this.rejectReady = undefined
                    resolve()
                }, reject)
            })
            socket.on('message', (raw) => {
                try {
                    // Bun's ws compatibility client can deliver the full message
                    // despite maxPayload. Refuse it before copying or parsing it.
                    if (this.maxPayload && messageBytes(raw) > this.maxPayload) {
                        this.close(NATIVE_PAYLOAD_LIMIT_ERROR)
                        return
                    }
                    this.receive(record(JSON.parse(raw.toString())))
                } catch {
                    this.close('Invalid native response')
                }
            })
            socket.on('close', () =>
                this.close('Native connection closed; refresh before retrying a mutation')
            )
            socket.on('error', (error: NodeJS.ErrnoException) =>
                this.close(error.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH'
                    ? NATIVE_PAYLOAD_LIMIT_ERROR
                    : 'Native connection failed; mutation outcome may be unknown')
            )
        })
        return this.ready
    }
    private emit(event: NativeEvent): void {
        for (const listener of this.listeners) listener(event)
    }
    private receive(message: NativeRecord): void {
        if (!message.method && typeof message.id === 'number') {
            const pending = this.pending.get(message.id)
            if (!pending) return
            this.pending.delete(message.id)
            clearTimeout(pending.timer)
            if (message.error) {
                const error = record(message.error)
                // A failed initialize leaves connect() rejected and cannot be reused.
                const ResponseError = this.rejectReady ? Error : NativeRpcError
                pending.reject(Object.assign(new ResponseError(text(error.message) ?? 'Native request failed'), {
                    code: error.code,
                    data: error.data,
                }))
            } else pending.resolve(message.result)
            return
        }
        const method = text(message.method)
        if (!method) return
        if (typeof message.id === 'number' || typeof message.id === 'string') {
            if (this.requests.size >= 64) {
                this.close('Too many pending native requests')
                return
            }
            const request = { id: message.id, method, params: message.params }
            this.resolvedRequests.delete(String(message.id))
            this.requests.set(String(message.id), request)
            this.emit({ method: 'hapi/request', params: request })
            return
        }
        if (method === 'serverRequest/resolved') {
            const id = record(message.params).requestId
            const threadId = text(record(this.requests.get(String(id))?.params).threadId)
                ?? text(record(message.params).threadId)
            if (threadId) {
                this.resolvedRequests.set(String(id), threadId)
                if (this.resolvedRequests.size > 128)
                    this.resolvedRequests.delete(this.resolvedRequests.keys().next().value!)
            }
            this.requests.delete(String(id))
            this.finishReply(String(id))
            this.emit({ method: 'hapi/requestResolved', params: { id } })
        }
        this.emit({ method, params: message.params })
    }
    private rawRequest(method: string, params: unknown): Promise<unknown> {
        if (this.disposed || this.socket?.readyState !== WebSocket.OPEN)
            return Promise.reject(new Error('Native connection unavailable'))
        if (this.pending.size >= NATIVE_REQUEST_LIMIT)
            return Promise.reject(new Error('Native request limit reached'))
        const id = ++this.sequence
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id)
                reject(new Error('Native request timed out; mutation outcome may be unknown'))
            }, 20_000)
            this.pending.set(id, { resolve, reject, timer })
            sendMessage(this.socket!, JSON.stringify({ id, method, params }), (error) => {
                if (!error) return
                const pending = this.pending.get(id)
                this.pending.delete(id)
                clearTimeout(timer)
                pending?.reject(error)
            })
        })
    }
    async request(method: string, params: unknown): Promise<unknown> {
        await this.connect()
        return this.rawRequest(method, params)
    }
    async reply(id: string, threadId: string, response: { result?: unknown; error?: unknown }): Promise<NativeReplyResult> {
        if (this.resolvedRequests.get(id) === threadId) return { resolved: true, alreadyResolved: true }
        const request = this.requests.get(id)
        if (!request || record(request.params).threadId !== threadId)
            throw new Error('Native request is no longer pending')
        if (this.socket?.readyState !== WebSocket.OPEN)
            throw new Error('Native connection unavailable')
        if (this.pendingReplies.has(id))
            throw new Error('Native reply is awaiting confirmation')
        // A WebSocket write only confirms local delivery. Keep the HTTP caller
        // waiting until the daemon resolves the request, even if browser SSE lags.
        return new Promise<NativeReplyResult>((resolve, reject) => {
            const timer = setTimeout(() => this.finishReply(id,
                new Error('Native reply was not confirmed; refresh before retrying')), 20_000)
            this.pendingReplies.set(id, { resolve, reject, timer })
            try {
                sendMessage(this.socket!, JSON.stringify({ id: request.id, ...response }), error => {
                    if (error) this.finishReply(id, error)
                })
            } catch (error) {
                this.finishReply(id, error instanceof Error ? error : new Error(String(error)))
            }
        })
    }
    private finishReply(id: string, error?: Error): void {
        const pending = this.pendingReplies.get(id)
        if (!pending) return
        this.pendingReplies.delete(id)
        clearTimeout(pending.timer)
        if (error) pending.reject(error)
        else pending.resolve({ resolved: true, alreadyResolved: false })
    }
    close(reason = 'Native connection released'): void {
        if (this.disposed) return
        this.disposed = true
        this.rejectReady?.(new Error(reason))
        this.rejectReady = undefined
        for (const pending of this.pending.values()) {
            clearTimeout(pending.timer)
            pending.reject(new Error(reason))
        }
        this.pending.clear()
        for (const id of this.pendingReplies.keys()) this.finishReply(id, new Error(reason))
        this.requests.clear()
        this.resolvedRequests.clear()
        this.socket?.terminate()
        this.emit({ method: 'hapi/disconnected', params: { error: reason } })
        this.listeners.clear()
    }
}
