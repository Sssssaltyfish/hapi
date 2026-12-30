import { afterEach, expect, it, vi } from 'vitest'
import { readNativeEventStream, subscribeNativeStream } from './nativeEventStream'

afterEach(() => vi.useRealTimers())

function stream() {
    let writer!: ReadableStreamDefaultController<Uint8Array>
    let signal!: AbortSignal
    const open = async (value: AbortSignal) => {
        signal = value
        return new Response(new ReadableStream<Uint8Array>({
            start(controller) {
                writer = controller
                signal.addEventListener('abort', () => controller.error(signal.reason), { once: true })
            },
        }))
    }
    return { open, send: (text: string) => writer.enqueue(new TextEncoder().encode(text)), signal: () => signal }
}

it('keeps a healthy stream alive with heartbeats and reconnects a silent stream', async () => {
    vi.useFakeTimers()
    const source = stream(), event = vi.fn()
    const result = readNativeEventStream(source.open, new AbortController().signal, event).catch(error => error)
    await vi.advanceTimersByTimeAsync(15_000)
    source.send('data: {"method":"hapi/heartbeat"}\r')
    source.send('\n\r\n')
    await vi.advanceTimersByTimeAsync(40_000)
    expect(event).toHaveBeenCalledWith({ method: 'hapi/heartbeat' })
    expect(source.signal().aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(await result).toEqual(new Error('Native event stream timed out'))
})

it('replaces a stale connection once across restore and online, and ignores late frames', async () => {
    vi.useFakeTimers()
    const open = vi.fn<Parameters<typeof subscribeNativeStream>[0]['open']>(() => new Promise(() => {}))
    const onEvent = vi.fn()
    const stop = subscribeNativeStream({ ready: 'hapi/ready', open, onEvent })
    vi.setSystemTime(Date.now() + 30_000)
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
    window.dispatchEvent(new Event('online'))
    expect(open).toHaveBeenCalledTimes(2)
    expect(open.mock.calls[0][0].aborted).toBe(true)
    for (const [, emit] of open.mock.calls) emit({ method: 'hapi/ready', params: {} })
    expect(onEvent).toHaveBeenCalledTimes(1)
    window.dispatchEvent(new Event('offline'))
    expect(open.mock.calls[1][0].aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(open).toHaveBeenCalledTimes(2)
    window.dispatchEvent(new Event('online'))
    stop()
    window.dispatchEvent(new Event('online'))
    expect(open).toHaveBeenCalledTimes(3)
    expect(open.mock.calls[2][0].aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
})

it('times out a connection that never receives headers', async () => {
    vi.useFakeTimers()
    const result = readNativeEventStream(signal => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    }), new AbortController().signal, vi.fn()).catch(error => error)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(await result).toEqual(new Error('Native event stream timed out'))
})
