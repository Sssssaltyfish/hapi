import type { NativeRegistry } from './registry'
import { record, text, type NativeConnection } from './transport'

type Size = { cols: number; rows: number }
type Callbacks = {
    ready: () => void
    output: (data: string) => void
    exit: (code: number | null) => void
    error: (message: string) => void
}

// One browser socket owns one daemon connection per terminal. No thread resume,
// reconnect, input replay or server-side scrollback.
export class NativeTerminal {
    private client?: NativeConnection
    private closed = false
    private ready = false
    private pendingSize?: Size
    private readonly processHandle = crypto.randomUUID()
    private readonly decoder = new TextDecoder()
    private pending = Promise.resolve()
    private queuedBytes = 0

    constructor(private readonly events: Callbacks) {}

    async open(registry: NativeRegistry, namespace: string, endpointId: string, threadId: string, size: Size) {
        try {
            const endpoint = registry.get(namespace, endpointId)
            const command = endpoint?.config.terminalCommand
            if (!endpoint || !command?.length || await registry.isDesktopDetached(namespace, endpointId, threadId))
                throw new Error('Unavailable terminal')
            if (this.closed) return
            const { service, config } = endpoint
            const thread = record(record(await service.readThread(threadId)).thread)
            if (this.closed) return
            const cwd = text(thread.cwd) ?? config.defaultCwd
            if (thread.id !== threadId || !cwd || registry.get(namespace, endpointId)?.service !== service)
                throw new Error('Unavailable thread')

            const client = this.client = service.terminalConnection()
            client.listeners.add(({ method, params }) => {
                if (this.closed) return
                if (method === 'hapi/disconnected') {
                    this.events.error('Terminal disconnected.')
                    return
                }
                const event = record(params)
                if (event.processHandle !== this.processHandle) return
                if (method === 'process/outputDelta' && typeof event.deltaBase64 === 'string') {
                    const data = this.decoder.decode(Buffer.from(event.deltaBase64, 'base64'), { stream: true })
                    if (data) this.events.output(data)
                    if (event.capReached) this.events.error('Terminal output limit reached.')
                } else if (method === 'process/exited') {
                    const tail = this.decoder.decode()
                    if (tail) this.events.output(tail)
                    this.events.exit(typeof event.exitCode === 'number' ? event.exitCode : null)
                }
            })
            await client.request('process/spawn', {
                processHandle: this.processHandle, command, cwd, tty: true, size,
                env: { TERM: 'xterm-256color', COLORTERM: 'truecolor' },
                timeoutMs: null, outputBytesCap: null,
            })
            if (this.closed) return
            this.ready = true
            if (this.pendingSize) this.resize(this.pendingSize)
            this.events.ready()
        } catch {
            if (!this.closed) this.events.error('Cannot start terminal. Check the shell, working directory and Codex version.')
        }
    }

    write(data: string) {
        this.send('process/writeStdin', { deltaBase64: Buffer.from(data).toString('base64') }, Buffer.byteLength(data))
    }

    resize(size: Size) {
        if (!this.ready) {
            this.pendingSize = size
            return
        }
        this.send('process/resizePty', { size }, 8)
    }

    private send(method: string, params: object, bytes: number) {
        if (this.closed || !this.ready) return
        // Keep input ordered even when the daemon handles RPCs concurrently.
        this.queuedBytes += bytes + 128
        if (this.queuedBytes > 1024 * 1024) {
            this.events.error('Terminal input queue full.')
            return
        }
        this.pending = this.pending.then(async () => {
            if (this.closed) return
            this.queuedBytes -= bytes + 128
            await this.client!.request(method, { processHandle: this.processHandle, ...params })
        }).catch(() => {
            if (!this.closed) this.events.error('Terminal input failed.')
        })
    }

    close() {
        this.closed = true
        // The daemon terminates all process handles when this connection closes,
        // including a spawn whose acknowledgement has not reached us yet.
        this.client?.close()
    }
}
