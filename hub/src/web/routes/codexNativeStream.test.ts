import { expect, test } from 'bun:test'
import { Hono } from 'hono'
import { gunzipSync } from 'node:zlib'
import type { NativeEvent } from '../../codexNative/transport'
import type { WebAppEnv } from '../middleware/auth'
import { nativeEventResponse } from './codexNativeStream'

async function connect(kind: 'catalog' | 'thread' = 'thread', encoding = 'identity', path = '/') {
    let emit!: (event: NativeEvent) => void
    let released = 0
    const app = new Hono<WebAppEnv>()
    app.get('/', c => nativeEventResponse(c, {
        kind,
        subscribe: async listener => {
            emit = listener
            return () => { released++ }
        },
    }))
    const response = await app.request(path, { headers: { 'Accept-Encoding': encoding } })
    return { response, emit, released: () => released }
}

const delta = (value: string, index = 0, turnId = 'turn') => ({
    method: 'item/reasoning/summaryTextDelta',
    params: { threadId: 'thread', turnId, itemId: 'i', summaryIndex: index, delta: value },
})

test('only the display stream drops unused deltas and preserves summaries and final results', async () => {
    for (const path of ['/', '/?deltas=display']) {
        const { emit, response } = await connect('thread', 'identity', path)
        const tool = { ...delta('preview'), method: 'item/commandExecution/outputDelta' }
        const final = { method: 'item/completed', params: { item: { id: 'i', aggregatedOutput: 'complete' } } }
        const events = [tool, delta('summary'), final, { method: 'hapi/disconnected' }]
        events.forEach(emit)
        const received = (await response.text()).trim().split('\n\n').map(frame => JSON.parse(frame.slice(6)))
        expect(received).toEqual(path === '/' ? events : events.slice(1))
    }
})

test('native deltas flush on the timer, across parts and turns, and before control events', async () => {
    const { emit, response, released } = await connect()
    const reader = response.body!.getReader()
    const read = async () => JSON.parse(new TextDecoder().decode((await reader.read()).value).slice(6))
    try {
        emit(delta('a'))
        emit(delta('b'))
        emit(delta('字'))
        expect(await read()).toEqual(delta('a'))
        expect(await read()).toEqual(delta('b字'))
        const request = { method: 'hapi/request', params: { id: 42 } }
        const end = { method: 'hapi/disconnected' }
        for (const event of [delta('1', 1), delta('2', 1), delta('3', 1), delta('4', 1, 'next'),
            delta('5', 1, 'next'), request, delta('6'), delta('7'), end]) emit(event)
        for (const expected of [delta('1', 1), delta('23', 1), delta('4', 1, 'next'),
            delta('5', 1, 'next'), request, delta('6'), delta('7'), end]) {
            expect(await read()).toEqual(expected)
        }
        expect((await reader.read()).done).toBe(true)
        expect(released()).toBe(1)
    } finally {
        await reader.cancel()
    }
})

test('a full replay and ready fit before the first read, a stalled thread cannot queue two oversized items', async () => {
    const { emit, response, released } = await connect()
    const text = '字'.repeat(100_000)
    for (let id = 0; id < 4; id++) emit({ method: 'item/started', params: { item: { id, text } } })
    emit({ method: 'hapi/ready', params: { text } })
    emit({ method: 'item/completed', params: { text } })
    emit({ method: 'item/completed', params: { text } })
    expect(released()).toBe(1)
    const events = (await response.text()).trim().split('\n\n').map(frame => JSON.parse(frame.slice(6)))
    expect(events.map(e => e.method)).toEqual([
        'item/started', 'item/started', 'item/started', 'item/started',
        'hapi/ready', 'item/completed', 'hapi/disconnected',
    ])
    expect(events.at(-1).params.reason).toBe('slow_consumer')
})

test('both native streams negotiate streaming gzip and close cleanly', async () => {
    for (const kind of ['catalog', 'thread'] as const) {
        const { emit, response, released } = await connect(kind, 'br, gzip')
        const ready = { method: kind === 'catalog' ? 'hapi/catalogReady' : 'hapi/ready' }
        emit(ready)
        emit({ method: 'hapi/disconnected' })
        expect(response.headers.get('Content-Encoding')).toBe('gzip')
        const bytes = await response.arrayBuffer()
        expect(gunzipSync(Buffer.from(bytes)).toString()).toContain(JSON.stringify(ready))
        expect(released()).toBe(1)
    }
})

test('cancelling a compressed stream during attach releases the late subscription', async () => {
    const app = new Hono<WebAppEnv>()
    let finish!: (release: () => void) => void
    let releases = 0
    app.get('/', c => nativeEventResponse(c, {
        kind: 'thread',
        subscribe: listener => {
            listener(delta('first'))
            listener(delta('pending'))
            return new Promise(resolve => { finish = resolve })
        },
    }))
    const response = await app.request('/', { headers: { 'Accept-Encoding': 'gzip' } })
    await response.body!.cancel()
    finish(() => { releases++ })
    await Promise.resolve()
    expect(releases).toBe(1)
})
