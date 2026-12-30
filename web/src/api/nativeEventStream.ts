import { canResumePage, subscribePageLifecycle } from '@/lib/pageLifecycle'
import type { NativeEvent } from '@/codex-native/types'

/** Native streams have a 15s Hub heartbeat, including while a daemon attaches. */
export async function readNativeEventStream(
    open: (signal: AbortSignal) => Promise<Response>,
    signal: AbortSignal,
    onEvent: (event: NativeEvent) => void,
): Promise<void> {
    const controller = new AbortController()
    const combined = AbortSignal.any([signal, controller.signal])
    let timer: ReturnType<typeof setTimeout>
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    const resetDeadline = (delay: number) => {
        clearTimeout(timer)
        timer = setTimeout(() => controller.abort(new Error('Native event stream timed out')), delay)
    }
    resetDeadline(20_000)
    try {
        const response = await open(combined)
        if (!response.body) throw new Error('Native event stream unavailable')
        reader = response.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        while (!combined.aborted) {
            const { value, done } = await reader.read()
            if (done) break
            resetDeadline(45_000)
            buffer += decoder.decode(value, { stream: true })
            // Normalize after joining chunks: CR and LF can arrive separately.
            buffer = buffer.replace(/\r\n/g, '\n')
            let boundary: number
            while ((boundary = buffer.indexOf('\n\n')) >= 0) {
                const frame = buffer.slice(0, boundary)
                buffer = buffer.slice(boundary + 2)
                const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
                if (data) onEvent(JSON.parse(data) as NativeEvent)
            }
        }
        combined.throwIfAborted()
    } finally {
        clearTimeout(timer!)
        controller.abort()
        // Do not hold reconnection behind a stalled stream's cancellation.
        if (reader) void reader.cancel().catch(() => {}).finally(() => reader?.releaseLock())
    }
}

// One owner for wakeups and retries. A live stream can reconcile in place.
// After a gap only the next handshake can safely trigger a snapshot.
export function subscribeNativeStream(options: {
    open: (signal: AbortSignal, emit: (event: NativeEvent) => void) => Promise<void>
    ready: 'hapi/ready' | 'hapi/catalogReady'
    onEvent: (event: NativeEvent) => void
    onDisconnect?: (error?: unknown) => void
    onResume?: () => void
}): () => void {
    let current: AbortController | undefined
    let retry: ReturnType<typeof setTimeout> | undefined
    let lastActivity = 0
    let failures = 0
    const stop = () => {
        clearTimeout(retry)
        current?.abort()
        current = undefined
    }
    const connect = async () => {
        if (current || !canResumePage()) return
        clearTimeout(retry)
        const controller = new AbortController()
        current = controller
        lastActivity = Date.now()
        let error: unknown
        try {
            await options.open(controller.signal, event => {
                if (controller.signal.aborted) return
                lastActivity = Date.now()
                if (event.method === options.ready) failures = 0
                options.onEvent(event)
            })
        } catch (cause) { error = cause }
        if (controller.signal.aborted) return
        stop()
        options.onDisconnect?.(error)
        retry = setTimeout(connect, Math.min(30_000, 2000 * 2 ** Math.min(failures++, 4)))
    }
    const unsubscribe = subscribePageLifecycle(event => {
        if (event === 'hidden') return
        if (event === 'offline' || (current && Date.now() - lastActivity > 20_000)) {
            const wasConnected = Boolean(current)
            stop()
            if (wasConnected) options.onDisconnect?.()
        }
        if (event === 'offline' || !canResumePage()) return
        if (current) options.onResume?.()
        else void connect()
    })
    void connect()
    return () => { unsubscribe(); stop() }
}
