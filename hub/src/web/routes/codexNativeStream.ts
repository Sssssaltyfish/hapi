import type { Context } from 'hono'
import type { NativeEvent, NativeRecord } from '../../codexNative/transport'
import type { WebAppEnv } from '../middleware/auth'
import { compressSseResponse } from '../sseCompression'

const WINDOW_MS = 28
const MAX_DELTA_CHARS = 16 * 1024
const QUEUE_BYTES = 256 * 1024
// Web displays tool results on item/completed and uses the reasoning summary.
// Other clients can still consume the original unfiltered stream.
const hiddenDeltas = new Set([
    'item/reasoning/textDelta',
    'item/commandExecution/outputDelta',
    'item/fileChange/outputDelta',
])
const textMethods = new Set([
    'item/agentMessage/delta',
    'item/plan/delta',
    'item/reasoning/summaryTextDelta',
    ...hiddenDeltas,
])

type Listener = (event: NativeEvent) => void
type Delta = { method: string; params: NativeRecord & { delta: string } }

function isTextDelta(event: NativeEvent): event is Delta {
    if (!textMethods.has(event.method)) return false
    const params = event.params as NativeRecord | undefined
    return typeof params?.delta === 'string' && params.delta.length > 0 && params.delta.length <= MAX_DELTA_CHARS &&
        typeof params.threadId === 'string' && typeof params.turnId === 'string' && typeof params.itemId === 'string'
}

function samePart(a: Delta, b: Delta): boolean {
    if (a.method !== b.method) return false
    // Includes summaryIndex, contentIndex and any future discriminators.
    const keys = Object.keys(a.params)
    return keys.length === Object.keys(b.params).length &&
        keys.every(key => key === 'delta' || a.params[key] === b.params[key])
}

function batchText(write: Listener) {
    let previous: Delta | undefined
    let pending = ''
    let deadline = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    function flush() {
        clearTimeout(timer)
        timer = undefined
        if (!previous || !pending) return
        const { method, params } = previous
        const delta = pending
        pending = ''
        deadline = performance.now() + WINDOW_MS
        write({ method, params: { ...params, delta } })
    }
    function send(event: NativeEvent) {
        const current = isTextDelta(event) ? event : undefined
        if (!current || !previous || !samePart(previous, current)) {
            flush()
            previous = current
            deadline = performance.now() + WINDOW_MS
            write(event)
            return
        }
        if (pending.length + current.params.delta.length > MAX_DELTA_CHARS) {
            flush()
            if (!previous) return // Queue overflow cancelled the stream.
        }
        pending += current.params.delta
        const delay = deadline - performance.now()
        if (pending.length >= MAX_DELTA_CHARS || delay <= 0) flush()
        else timer ??= setTimeout(flush, delay)
    }
    function cancel() {
        clearTimeout(timer)
        previous = undefined
        pending = ''
    }
    return { send, cancel }
}

type NativeStream = {
    kind: 'catalog' | 'thread'
    subscribe: (listener: Listener) => Promise<() => void>
    subscribeLocal?: (listener: Listener) => () => void
}

export function nativeEventResponse(c: Context<WebAppEnv>, source: NativeStream): Response {
    const signal = c.req.raw.signal
    const displayOnly = source.kind === 'thread' && c.req.query('deltas') === 'display'
    const encoder = new TextEncoder()
    const frame = (event: NativeEvent) => encoder.encode(`data: ${JSON.stringify(event)}\n\n`)
    let cleanup: () => void
    let frameCost = 0
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            let closed = false
            let release: (() => void) | undefined
            let releaseLocal: (() => void) | undefined
            let heartbeat: ReturnType<typeof setInterval> | undefined
            let replaySlots = source.kind === 'thread' ? 4 : 0
            function close() {
                if (closed) return
                cleanup()
                controller.close()
            }
            function write(event: NativeEvent) {
                if (closed) return
                const bytes = frame(event)
                frameCost = bytes.byteLength
                if (source.kind === 'thread') {
                    // NativeLiveText can synchronously replay four large items before
                    // ready. Reserve room for this prefix so reconnect always fits.
                    if (event.method === 'hapi/ready' || (event.method === 'item/started' && replaySlots > 0)) {
                        replaySlots = event.method === 'hapi/ready' ? 0 : replaySlots - 1
                        frameCost = Math.min(frameCost, 16 * 1024)
                    } else if (frameCost > QUEUE_BYTES / 2) {
                        // Permit a single oversized native item and its following
                        // deltas. Two such frames cannot fit in the same queue.
                        frameCost = QUEUE_BYTES / 2 + 1
                    }
                }
                if (frameCost > (controller.desiredSize ?? 0)) {
                    // EOF itself forces revalidation on reconnect, even if the
                    // client never receives the diagnostic event.
                    controller.enqueue(frame({ method: 'hapi/disconnected', params: { reason: 'slow_consumer' } }))
                    close()
                    return
                }
                controller.enqueue(bytes)
                if (event.method === 'hapi/disconnected') close()
            }
            const batch = source.kind === 'thread' ? batchText(write) : undefined
            cleanup = () => {
                if (closed) return
                closed = true
                signal.removeEventListener('abort', close)
                clearInterval(heartbeat)
                batch?.cancel()
                release?.()
                releaseLocal?.()
            }
            if (signal.aborted) return close()
            signal.addEventListener('abort', close, { once: true })
            let progress = false
            const send: Listener = event => {
                if (closed) return
                // Raw and legacy copies can contain the entire growing answer.
                if (event.method.startsWith('codex/event/') || event.method === 'rawResponseItem/completed') return
                if (displayOnly && hiddenDeltas.has(event.method)) {
                    progress = true
                    return
                }
                if (batch) batch.send(event)
                else write(event)
            }
            heartbeat = setInterval(() => {
                send({ method: 'hapi/heartbeat', params: { timestamp: Date.now(), ...(progress ? { progress: true } : {}) } })
                progress = false
            }, 15_000)
            heartbeat.unref()
            async function attach() {
                try {
                    releaseLocal = source.subscribeLocal?.(send)
                    if (closed) return releaseLocal?.()
                    const unsubscribe = await source.subscribe(send)
                    if (closed) unsubscribe()
                    else release = unsubscribe
                } catch (error) {
                    const message = error instanceof Error ? error.message : String(error)
                    send({
                        method: 'hapi/disconnected',
                        params: source.kind === 'thread' ? { error: message } : undefined,
                    })
                }
            }
            void attach()
        },
        cancel: () => cleanup(),
    }, {
        highWaterMark: QUEUE_BYTES,
        // The stream evaluates size synchronously during enqueue.
        size: () => frameCost,
    })
    return compressSseResponse(new Response(stream, { headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no',
        'Vary': 'Accept-Encoding',
    } }), c.req.header('Accept-Encoding'))
}
