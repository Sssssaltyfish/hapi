import { act, renderHook, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import { projectNativeItems } from './projectNativeItems'
import { useNativeThread } from './useNativeThread'
import type { NativeEvent, NativeItemEntry, NativePage } from './types'

const entry = (id: string) => ({ turnId: 'turn', item: { id, type: 'agentMessage', text: id }, startedAtMs: 1234 })
const start = (id: string, text = '', turnId = 'turn') => ({
    method: 'item/started', params: { turnId, item: { id, type: 'agentMessage', text } },
})
const deferredPage = () => {
    let resolve!: (page: NativePage<NativeItemEntry>) => void
    const promise = new Promise<NativePage<NativeItemEntry>>(done => { resolve = done })
    return { promise, resolve }
}

describe('native thread window', () => {
    it('fills a cold view immediately, covers the attach gap, then reopens from cache with one fresh read', async () => {
        vi.useFakeTimers()
        let emit!: (event: NativeEvent) => void
        const api = {
            getCodexNativeThread: vi.fn().mockResolvedValue({ thread: { status: 'idle' } }),
            getCodexNativeActiveTurn: vi.fn().mockResolvedValue({ activeTurn: null }),
            getCodexNativeItems: vi.fn().mockResolvedValueOnce({ data: [entry('cold')], nextCursor: null })
                .mockResolvedValueOnce({ data: [entry('gap')], nextCursor: null })
                .mockResolvedValue({ data: [entry('fresh')], nextCursor: null }),
            streamCodexNativeEvents: (_: string, __: AbortSignal, next: typeof emit) => { emit = next; return new Promise<void>(() => {}) },
        }
        const open = () => renderHook(() => useNativeThread(api as unknown as ApiClient, 'reopen', true, 'reopen-cache', false, false))
        const attach = () => act(async () => {
            emit({ method: 'hapi/ready', params: {} })
            await vi.advanceTimersByTimeAsync(2000)
        })
        let view = open()
        try {
            await act(async () => { await vi.advanceTimersByTimeAsync(10) })
            expect(view.result.current.items.at(-1)?.item.id).toBe('cold')
            await attach()
            expect(view.result.current.items.at(-1)?.item.id).toBe('gap')
            expect(api.getCodexNativeThread).toHaveBeenCalledTimes(1)
            expect(api.getCodexNativeActiveTurn).toHaveBeenCalledTimes(1)
            view.unmount()
            view = open()
            expect(view.result.current.items.at(-1)?.item.id).toBe('gap')
            act(() => { view.result.current.followTail(); view.result.current.followTail() })
            expect(api.getCodexNativeItems).toHaveBeenCalledTimes(2)
            await attach()
            expect(view.result.current.items.at(-1)?.item.id).toBe('fresh')
            expect(api.getCodexNativeItems).toHaveBeenCalledTimes(3)
            expect(api.getCodexNativeThread).toHaveBeenCalledTimes(2)
            expect(api.getCodexNativeActiveTurn).toHaveBeenCalledTimes(2)
        } finally {
            view.unmount()
            vi.useRealTimers()
        }
    })

    it('rechecks stale active metadata without a turn ID, then stops probing after idle', async () => {
        vi.useFakeTimers()
        let emit!: (event: NativeEvent) => void
        const api = {
            getCodexNativeThread: vi.fn().mockResolvedValueOnce({ thread: { status: 'active' } })
                .mockRejectedValueOnce(new Error('slow link')).mockResolvedValue({ thread: { status: 'idle' } }),
            getCodexNativeActiveTurn: vi.fn().mockResolvedValue({ activeTurn: null }),
            getCodexNativeItems: vi.fn().mockResolvedValue({ data: [], nextCursor: null }),
            streamCodexNativeEvents: (_: string, __: AbortSignal, next: typeof emit) => { emit = next; return new Promise<void>(() => {}) },
        }
        const { result, unmount } = renderHook(() => useNativeThread(api as unknown as ApiClient, 'missed-stop'))
        const beat = () => act(async () => {
            await vi.advanceTimersByTimeAsync(15_000)
            emit({ method: 'hapi/heartbeat', params: {} })
        })
        try {
            await act(async () => {
                emit({ method: 'hapi/ready', params: {} })
                await vi.advanceTimersByTimeAsync(1000)
            })
            expect(result.current.detail).toMatchObject({ activeTurn: null, thread: { status: 'active' } })
            await beat()
            expect(result.current.detail.thread).toMatchObject({ status: 'idle' })
            await beat()
            expect(api.getCodexNativeThread).toHaveBeenCalledTimes(3)
            expect(api.getCodexNativeItems).toHaveBeenCalledTimes(2)
        } finally {
            unmount()
            vi.useRealTimers()
        }
    })

    it('verifies a missed start from the matching catalog row without reopening the stream', async () => {
        vi.useFakeTimers()
        let emit!: (event: NativeEvent) => void
        const api = {
            getCodexNativeThread: vi.fn().mockResolvedValue({ thread: { status: 'idle' } }),
            getCodexNativeActiveTurn: vi.fn().mockResolvedValue({ activeTurn: null }),
            getCodexNativeItems: vi.fn().mockResolvedValue({ data: [], nextCursor: null }),
            streamCodexNativeEvents: vi.fn((_: string, __: AbortSignal, next: typeof emit) => { emit = next; return new Promise<void>(() => {}) }),
        }
        const { result, rerender, unmount } = renderHook((busy: boolean) =>
            useNativeThread(api as unknown as ApiClient, 'missed-start', true, undefined, false, busy), { initialProps: false })
        try {
            await act(async () => {
                emit({ method: 'hapi/ready', params: {} })
                await vi.advanceTimersByTimeAsync(2000)
            })
            const turn = { id: 'verified', status: 'inProgress' }
            api.getCodexNativeActiveTurn.mockResolvedValue({ activeTurn: turn })
            api.getCodexNativeThread.mockResolvedValue({ thread: { status: 'active' } })
            rerender(true)
            expect(result.current.detail.activeTurn).toBeNull()
            await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
            expect(result.current.detail.activeTurn).toEqual(turn)
            expect(api.streamCodexNativeEvents).toHaveBeenCalledTimes(1)
        } finally {
            unmount()
            vi.useRealTimers()
        }
    })

    it('does not replay the beginning of a long turn when the latest page advances or the turn ends', async () => {
        let emit!: (event: NativeEvent) => void
        const turn = { id: 'turn', status: 'inProgress' }
        const page = [entry('first'), entry('second')]
        const api = {
            getCodexNativeThread: async () => ({}),
            getCodexNativeActiveTurn: async () => ({ activeTurn: turn }),
            getCodexNativeItems: async () => ({ data: [...page].reverse(), nextCursor: 'older' }),
            streamCodexNativeEvents: (_: string, __: AbortSignal, next: typeof emit) => { emit = next; return new Promise<void>(() => {}) },
        }
        const { result, unmount } = renderHook(() => useNativeThread(api as unknown as ApiClient, 'long-turn'))
        await waitFor(() => expect(result.current.loading).toBe(false))
        act(() => {
            emit({ ...start('first', 'first'), method: 'item/completed' })
            emit(start('tail', 'partial'))
        })
        page.shift()
        page.push(entry('third'))
        await act(async () => result.current.latest())
        const ids = () => result.current.items.map(e => e.item.id)
        expect(ids()).toEqual(['second', 'third', 'tail'])
        act(() => emit({ method: 'turn/completed', params: { turn: { ...turn, status: 'completed',
            items: ['first', 'second', 'third', 'tail', 'final'].map(id => entry(id).item) } } }))
        expect(ids()).toEqual(['second', 'third', 'tail', 'final'])
        unmount()
    })

    it('coalesces refreshes without losing the last update or rewinding a turn on attach', async () => {
        const stale = deferredPage()
        let emit!: (event: NativeEvent) => void
        const api = {
            getCodexNativeThread: async () => ({}),
            getCodexNativeActiveTurn: async () => ({ activeTurn: null }),
            getCodexNativeItems: vi.fn().mockReturnValueOnce(stale.promise)
                .mockResolvedValue({ data: [entry('final')], nextCursor: null }),
            streamCodexNativeEvents: (_: string, __: AbortSignal, next: typeof emit) => { emit = next; return new Promise<void>(() => {}) },
        }
        const { result, unmount } = renderHook(() => useNativeThread(api as unknown as ApiClient, 'late-attach'))
        act(() => {
            emit({ method: 'turn/started', params: { turn: { id: 'active', status: 'inProgress' } } })
            emit({ method: 'hapi/ready', params: { thread: { status: 'idle' }, activeTurn: null } })
        })
        await act(async () => {
            await Promise.all([result.current.latest(), result.current.latest()])
            stale.resolve({ data: [entry('old')], nextCursor: null })
        })
        expect(result.current.detail.activeTurn).toMatchObject({ id: 'active' })
        expect(result.current.items.map(value => value.item.id)).toEqual(['final'])
        expect(api.getCodexNativeItems).toHaveBeenCalledTimes(2)
        unmount()
    })

    it('recovers a missed start after submission and commits the final summary before history catches up', async () => {
        let emit!: (event: NativeEvent) => void
        const turn = { id: 'turn', status: 'inProgress' }
        const api = {
            getCodexNativeThread: async () => ({}),
            getCodexNativeActiveTurn: vi.fn().mockResolvedValueOnce({ activeTurn: null }).mockResolvedValue({ activeTurn: turn }),
            getCodexNativeItems: async () => ({ data: [entry('old')], nextCursor: null }),
            streamCodexNativeEvents: (_: string, __: AbortSignal, next: typeof emit) => { emit = next; return new Promise<void>(() => {}) },
        }
        const { result, unmount } = renderHook(() => useNativeThread(api as unknown as ApiClient, 'boundaries'))
        await waitFor(() => expect(result.current.detail.activeTurn).toBeNull())
        act(() => emit({ method: 'hapi/ready', params: { tokenUsage: { last: { totalTokens: 400 }, modelContextWindow: 2000 } } }))
        expect(result.current.contextUsage).toMatchObject({ used: 400, max: 2000 })
        await act(async () => result.current.refreshAfterSend())
        expect(result.current.detail.activeTurn).toEqual(turn)
        act(() => {
            emit(start('reply', 'part'))
            emit({ method: 'turn/completed', params: { turn: { ...turn, status: 'completed',
                items: [{ id: 'reply', type: 'agentMessage', text: 'part two' }] } } })
        })
        expect(result.current.detail.activeTurn).toBeNull()
        await act(async () => result.current.latest())
        expect(result.current.items.map(entry => entry.item.text)).toEqual(['old', 'part two'])
        unmount()
    })

    it('never renders an orphan suffix before receiving the whole answer', async () => {
        const history = deferredPage()
        let emit!: (event: NativeEvent) => void
        const api = {
            getCodexNativeThread: async () => ({}),
            getCodexNativeActiveTurn: async () => ({ activeTurn: { id: 'turn', status: 'inProgress' } }),
            getCodexNativeItems: () => history.promise,
            streamCodexNativeEvents: (_: string, __: AbortSignal, next: typeof emit) => { emit = next; return new Promise<void>(() => {}) },
        }
        const { result, unmount } = renderHook(() => useNativeThread(api as unknown as ApiClient, 'mid-answer'))
        const delta = (delta: string) => emit({ method: 'item/agentMessage/delta', params: { turnId: 'turn', itemId: 'm', delta } })
        act(() => delta('middle and more'))
        await act(async () => history.resolve({ data: [], nextCursor: null }))
        expect(result.current.items).toEqual([])
        const full = start('m', 'beginning middle and more end')
        act(() => emit({ ...full, method: 'item/completed' }))
        expect(result.current.items[0]?.item.text).toBe('beginning middle and more end')
        unmount()
    })

    it('keeps the live answer across return to latest and reopening before history catches up', async () => {
        let emit!: (event: NativeEvent) => void
        const api = {
            getCodexNativeThread: async () => ({}),
            getCodexNativeActiveTurn: async () => ({ activeTurn: { id: 'turn', status: 'inProgress' } }),
            getCodexNativeItems: async () => ({ data: [entry('before')], nextCursor: null }),
            streamCodexNativeEvents: (_: string, __: AbortSignal, next: typeof emit) => { emit = next; return new Promise<void>(() => {}) },
        }
        const open = () => renderHook(() => useNativeThread(api as unknown as ApiClient, 'live', true, 'live-tail'))
        const delta = (delta: string) => emit({ method: 'item/agentMessage/delta', params: { turnId: 'turn', itemId: 'm', delta } })
        const first = open()
        await waitFor(() => expect(first.result.current.loading).toBe(false))
        act(() => { emit(start('m')); delta('first') })
        await waitFor(() => expect(first.result.current.items.at(-1)?.item.text).toBe('first'))
        await act(async () => first.result.current.latest(true))
        expect(first.result.current.items.at(-1)?.item.text).toBe('first')
        first.unmount()
        const second = open()
        await waitFor(() => expect(second.result.current.loading).toBe(false))
        act(() => { emit(start('m', 'first missed')); delta(' second') })
        await waitFor(() => expect(second.result.current.items.map(x => x.item.text)).toEqual(['before', 'first missed second']))
        second.unmount()
    })

    it('keeps growing the same answer through a seek and a stale history read', async () => {
        let emit!: (event: NativeEvent) => void
        const api = {
            getCodexNativeThread: async () => ({}), getCodexNativeActiveTurn: async () => ({ activeTurn: { id: 't', status: 'inProgress' } }),
            getCodexNativeItems: vi.fn().mockResolvedValue({ data: [], nextCursor: null }),
            streamCodexNativeEvents: (_: string, __: AbortSignal, next: typeof emit) => { emit = next; return new Promise<void>(() => {}) },
        }
        const { result, unmount } = renderHook(() => useNativeThread(api as unknown as ApiClient, 'thread'))
        const delta = (text: string) => emit({ method: 'item/agentMessage/delta', params: { turnId: 't', itemId: 'm', delta: text } })
        const text = () => result.current.items.map(entry => entry.item.text)
        await waitFor(() => expect(result.current.loading).toBe(false))
        act(() => { emit(start('m', '', 't')); delta('first') })
        await waitFor(() => expect(text()).toEqual(['first']))
        api.getCodexNativeItems.mockResolvedValueOnce({ data: [entry('old')], nextCursor: null, backwardsCursor: 'newer' })
        await act(async () => { expect(await result.current.seek(null, () => true)).toBe(true) })
        act(() => delta(' while away'))
        expect(text()).toEqual(['old'])
        await act(async () => result.current.latest(true))
        expect(text()).toEqual(['first while away'])
        act(() => delta(' second'))
        await waitFor(() => expect(text()).toEqual(['first while away second']))
        api.getCodexNativeItems.mockResolvedValue({ data: [{ turnId: 't', item: { id: 'm', type: 'agentMessage', text: 'first' } }], nextCursor: null })
        await act(async () => result.current.latest())
        expect(text()).toEqual(['first while away second'])
        act(() => { delta(' third'); emit({ method: 'item/completed', params: { turnId: 't', item: { id: 'm', type: 'agentMessage', text: 'final' } } }) })
        expect(text()).toEqual(['final'])
        unmount()
    })
    it('resolves requests whose IDs change JSON type', async () => {
        let event!: (value: NativeEvent) => void
        const api = {
            getCodexNativeThread: vi.fn().mockResolvedValue({ thread: { id: 'request-resolution' } }),
            getCodexNativeActiveTurn: vi.fn().mockResolvedValue({ activeTurn: null }),
            getCodexNativeItems: vi.fn().mockResolvedValue({ data: [], nextCursor: null }),
            streamCodexNativeEvents: vi.fn((_id: string, _signal: AbortSignal, onEvent: typeof event) => { event = onEvent; return new Promise<void>(() => {}) }),
        }
        const { result, unmount } = renderHook(() => useNativeThread(api as unknown as ApiClient, 'request-resolution'))
        await waitFor(() => expect(result.current.loading).toBe(false))
        act(() => event({ method: 'hapi/request', params: { id: 42, method: 'item/tool/requestUserInput' } }))
        act(() => event({ method: 'hapi/request', params: { id: '42', method: 'item/tool/requestUserInput' } }))
        expect(result.current.requests).toHaveLength(1)
        act(() => event({ method: 'hapi/requestResolved', params: { id: 42 } }))
        expect(result.current.requests).toHaveLength(0)
        unmount()
    })

    it('streams public summary slots without rolling back live text or mutating the history window', async () => {
        let event!: (value: NativeEvent) => void
        let resolvePage!: (page: NativePage<NativeItemEntry>) => void
        let resolveTurn!: (value: unknown) => void
        const initial = new Promise<NativePage<NativeItemEntry>>(done => { resolvePage = done })
        const turn = new Promise(done => { resolveTurn = done })
        const api = {
            getCodexNativeThread: vi.fn().mockResolvedValue({ thread: { id: 'reasoning-stream' } }),
            getCodexNativeActiveTurn: vi.fn().mockReturnValue(turn),
            getCodexNativeItems: vi.fn().mockReturnValue(initial),
            streamCodexNativeEvents: vi.fn((_id: string, _signal: AbortSignal, onEvent: typeof event) => { event = onEvent; return new Promise<void>(() => {}) }),
        }
        const { result, unmount } = renderHook(() => useNativeThread(api as unknown as ApiClient, 'reasoning-stream'))
        const params = { threadId: 'reasoning-stream', turnId: 'turn', itemId: 'reasoning' }
        const send = (method: string, value: Record<string, unknown>) => event({ method, params: { ...params, ...value } })
        const summary = () => result.current.items.find(value => value.item.id === 'reasoning')?.item.summary
        act(() => {
            send('turn/started', { turn: { id: 'turn', status: 'inProgress' } })
            send('item/reasoning/summaryPartAdded', { summaryIndex: 0 })
            send('item/reasoning/summaryTextDelta', { summaryIndex: 0, delta: 'First' })
            send('item/reasoning/summaryPartAdded', { summaryIndex: 1 })
            send('item/reasoning/summaryTextDelta', { summaryIndex: 2, delta: 'Third' })
            send('item/reasoning/summaryPartAdded', { summaryIndex: 2 })
            send('item/started', { item: { id: 'reasoning', type: 'reasoning', summary: [] } })
        })
        await act(async () => resolvePage({
            data: [{ turnId: 'turn', item: { id: 'reasoning', type: 'reasoning', summary: ['Fir'] } }],
            nextCursor: 'older',
        }))
        expect(summary()).toEqual(['First', '', 'Third'])
        act(() => {
            send('item/completed', { item: { id: 'reasoning', type: 'reasoning', summary: ['First', '', 'Third done'] } })
            send('turn/completed', { turn: { id: 'turn', status: 'completed' } })
            result.current.browseHistory()
            send('item/reasoning/summaryTextDelta', { itemId: 'new', summaryIndex: 0, delta: 'Newer item' })
        })
        await act(async () => resolveTurn({ activeTurn: { id: 'turn', status: 'inProgress' } }))
        expect(summary()).toEqual(['First', '', 'Third done'])
        expect(result.current.detail.activeTurn).toBeNull()
        expect(result.current.items.map(value => value.item.id)).toEqual(['reasoning'])
        unmount()
    })

    it('keeps confirmed settings when an older detail read finishes late', async () => {
        let resolve!: (value: Record<string, unknown>) => void
        const response = new Promise<Record<string, unknown>>(done => { resolve = done })
        const api = {
            getCodexNativeThread: vi.fn().mockReturnValue(response),
            getCodexNativeActiveTurn: vi.fn().mockResolvedValue({ activeTurn: null }),
            getCodexNativeItems: vi.fn().mockResolvedValue({ data: [], nextCursor: null }),
            streamCodexNativeEvents: vi.fn(() => new Promise<void>(() => {})),
        }
        const { result, unmount } = renderHook(() => useNativeThread(api as unknown as ApiClient, 'settings-race'))
        act(() => result.current.applySettings({ model: 'model', effort: 'high' }))
        await act(async () => resolve({ thread: { id: 'settings-race' }, threadSettings: { effort: 'low' } }))
        expect(result.current.detail.threadSettings).toEqual({ model: 'model', effort: 'high' })
        unmount()
    })

    it('retains real live context across history/cache re-entry and clears it on rollback', async () => {
        let event!: (value: NativeEvent) => void
        const api = {
            getCodexNativeThread: vi.fn().mockResolvedValue({ thread: { id: 'context-state' } }),
            getCodexNativeActiveTurn: vi.fn().mockResolvedValue({ activeTurn: null }),
            getCodexNativeItems: vi.fn().mockResolvedValue({ data: [entry('context-item')], nextCursor: 'older' }),
            streamCodexNativeEvents: vi.fn((_id: string, _signal: AbortSignal, onEvent: typeof event) => { event = onEvent; return new Promise<void>(() => {}) }),
        }
        const first = renderHook(() => useNativeThread(api as unknown as ApiClient, 'context-state', true, 'context-state-cache'))
        await waitFor(() => expect(first.result.current.loading).toBe(false))
        expect(first.result.current.contextUsage).toBeNull()
        act(() => { event({ method: 'thread/tokenUsage/updated', params: { threadId: 'different-thread', tokenUsage: { last: { totalTokens: 1 }, modelContextWindow: 200000 } } }) })
        expect(first.result.current.contextUsage).toBeNull()
        act(() => { event({ method: 'thread/tokenUsage/updated', params: { threadId: 'context-state', tokenUsage: { last: { inputTokens: 1000, totalTokens: 1200 }, total: { totalTokens: 9_000_000 }, modelContextWindow: 200000 } } }); first.result.current.browseHistory() })
        await act(async () => { await first.result.current.older() })
        expect(first.result.current.contextUsage).toMatchObject({ used: 1200, max: 200000 })
        first.unmount()
        const next = renderHook(() => useNativeThread(api as unknown as ApiClient, 'context-state', true, 'context-state-cache', true))
        expect(next.result.current.contextUsage).toMatchObject({ used: 1200, max: 200000 })
        await waitFor(() => expect(next.result.current.loading).toBe(false))
        act(() => { event({ method: 'thread/rolledBack', params: { threadId: 'context-state' } }); next.unmount() })
        const restored = renderHook(() => useNativeThread(api as unknown as ApiClient, 'context-state', true, 'context-state-cache', true))
        expect(restored.result.current.contextUsage).toBeNull()
        restored.unmount()
    })
    it('keeps an actively read window stable when live items and a newer tail arrive', async () => {
        let event!: (value: NativeEvent) => void
        const api = {
            getCodexNativeThread: vi.fn().mockResolvedValue({ thread: { id: 'reading-live' } }),
            getCodexNativeActiveTurn: vi.fn().mockResolvedValue({ activeTurn: null }),
            getCodexNativeItems: vi.fn().mockResolvedValueOnce({ data: [entry('reading')], nextCursor: 'older', backwardsCursor: 'opaque-forward-reading' })
                .mockResolvedValue({ data: [entry('new-tail')], nextCursor: 'other-older', backwardsCursor: 'other-forward' }),
            streamCodexNativeEvents: vi.fn((_id: string, _signal: AbortSignal, onEvent: typeof event) => { event = onEvent; return new Promise<void>(() => {}) }),
        }
        const { result, unmount } = renderHook(() => useNativeThread(api as unknown as ApiClient, 'reading-live'))
        await waitFor(() => expect(result.current.loading).toBe(false))
        act(() => { result.current.browseHistory(); event({ method: 'item/completed', params: { item: entry('live-update').item } }) })
        await act(async () => { await result.current.latest() })
        expect(result.current.items.map(value => value.item.id)).toEqual(['reading'])
        expect(result.current.hasNewer).toBe(true)
        expect(result.current.newerCursor).toBe('opaque-forward-reading')
        unmount()
    })

    it('keeps the retained live process current while the reader has stopped following the tail', async () => {
        let event!: (value: NativeEvent) => void
        const recent: NativeItemEntry[] = [
            { turnId: 'turn', item: { id: 'first', type: 'reasoning', summary: ['First heading'] } },
            entry('reading'),
        ]
        const api = {
            getCodexNativeThread: vi.fn().mockResolvedValue({ thread: { id: 'retained-live' } }),
            getCodexNativeActiveTurn: vi.fn().mockResolvedValue({ activeTurn: { id: 'turn', status: 'inProgress' } }),
            getCodexNativeItems: vi.fn().mockResolvedValue({ data: recent, nextCursor: 'opaque-older', backwardsCursor: 'opaque-newer' }),
            streamCodexNativeEvents: vi.fn((_id: string, _signal: AbortSignal, onEvent: typeof event) => { event = onEvent; return new Promise<void>(() => {}) }),
        }
        const { result, unmount } = renderHook(() => useNativeThread(api as unknown as ApiClient, 'retained-live'))
        await waitFor(() => expect(result.current.loading).toBe(false))
        const send = (method: string, params: NativeEvent['params']) => event({ method, params: { threadId: 'retained-live', turnId: 'turn', ...params } })
        const reasoning = (turnId?: string) => projectNativeItems(result.current.items, [], true, undefined, turnId)
            .messages.find(message => message.id === 'native:latest:summary:1')?.content
        act(() => {
            result.current.browseHistory()
            send('item/started', { item: { id: 'latest', type: 'reasoning', summary: ['Beginning'] } })
            send('item/reasoning/summaryPartAdded', { itemId: 'latest', summaryIndex: 1 })
            send('item/reasoning/summaryTextDelta', { itemId: 'latest', summaryIndex: 1, delta: 'Live heading' })
            send('item/started', { item: { id: 'command', type: 'commandExecution', command: 'pwd', status: 'inProgress' } })
        })
        expect(result.current.includesLiveTail).toBe(true)
        expect(reasoning('turn')).toMatchObject({
            content: { data: { message: 'Live heading' } }, meta: { nativeReasoningActive: true },
        })
        expect(result.current.items.map(({ item }) => item.id)).toEqual(['reading', 'first', 'latest', 'command'])
        expect(result.current.cursor).toBe('opaque-older')
        expect(result.current.newerCursor).toBe('opaque-newer')

        const read = deferredPage()
        api.getCodexNativeItems.mockReturnValueOnce(read.promise)
        const refresh = result.current.latest()
        act(() => send('item/reasoning/summaryTextDelta', { itemId: 'latest', summaryIndex: 1, delta: '!' }))
        await act(async () => {
            read.resolve({ data: [{ turnId: 'turn', item: { id: 'latest', type: 'reasoning', summary: ['Beginning', 'Full Live heading!'] } }], nextCursor: null })
            await refresh
        })
        expect(reasoning('turn')).toMatchObject({ content: { data: { message: 'Full Live heading!' } } })
        act(() => {
            send('item/completed', { item: { id: 'latest', type: 'reasoning', summary: ['Beginning', 'Full Live heading!'] } })
            send('item/completed', { item: { id: 'command', type: 'commandExecution', command: 'pwd', status: 'completed' } })
        })
        expect(reasoning('turn')).toMatchObject({ meta: { nativeReasoningActive: false } })
        api.getCodexNativeItems.mockResolvedValueOnce({
            data: [{ turnId: 'turn', item: { id: 'command', type: 'commandExecution', status: 'inProgress' } }],
            nextCursor: null,
        })
        await act(async () => result.current.latest())
        expect(result.current.items.at(-1)?.item.status).toBe('completed')

        act(() => {
            send('turn/completed', { turn: { id: 'turn', status: 'completed' } })
        })
        expect(result.current.detail.activeTurn).toBeNull()
        expect(reasoning()).toMatchObject({ meta: { nativeReasoningActive: false } })
        expect(result.current.items.at(-1)?.item.status).toBe('completed')
        expect(result.current.items[0].item.id).toBe('reading')
        unmount()
    })

    it('scrolls back through evicted newer pages with opaque reverse cursors and a bounded window', async () => {
        const range = (start: number, end: number) => Array.from({ length: end - start + 1 }, (_, i) => entry(`n-${start + i}`))
        const pages = new Map<string, { data: ReturnType<typeof entry>[]; nextCursor: string | null; backwardsCursor: string | null }>()
        pages.set('latest', { data: range(351, 400).reverse(), nextCursor: 'opaque-older-1', backwardsCursor: 'opaque-forward-400' })
        for (let i = 1; i <= 6; i++) {
            const end = 400 - i * 50
            pages.set(`opaque-older-${i}`, { data: range(end - 49, end).reverse(), nextCursor: `opaque-older-${i + 1}`, backwardsCursor: `opaque-forward-${end}` })
        }
        for (let start = 100; start <= 350; start += 50) pages.set(`opaque-forward-${start}`, {
            data: range(start, start + 49), nextCursor: `opaque-forward-${start + 50}`, backwardsCursor: `opaque-reverse-${start}`,
        })
        pages.set('opaque-forward-400', { data: range(400, 400), nextCursor: null, backwardsCursor: 'opaque-reverse-400' })
        const api = {
            getCodexNativeThread: vi.fn().mockResolvedValue({ thread: { id: 'bidirectional' } }),
            getCodexNativeActiveTurn: vi.fn().mockResolvedValue({ activeTurn: null }),
            getCodexNativeItems: vi.fn(async (_id: string, cursor?: string) => pages.get(cursor ?? 'latest')!),
            streamCodexNativeEvents: vi.fn(() => new Promise<void>(() => {})),
        }
        const { result, unmount } = renderHook(() => useNativeThread(api as unknown as ApiClient, 'bidirectional'))
        await waitFor(() => expect(result.current.loading).toBe(false))
        for (let i = 0; i < 6; i++) await act(async () => { await result.current.older() })
        expect(result.current.items).toHaveLength(300)
        expect(result.current.items[0].item.id).toBe('n-51')
        expect(result.current.items.at(-1)?.item.id).toBe('n-350')
        const beforeApply = vi.fn(() => true)
        await act(async () => { await result.current.newer(beforeApply) })
        expect(api.getCodexNativeItems).toHaveBeenCalledWith('bidirectional', 'opaque-forward-350', 'asc', expect.any(AbortSignal), 'preview')
        expect(api.getCodexNativeItems.mock.calls.filter(call => call[1] === 'opaque-forward-350')).toHaveLength(1)
        expect(beforeApply).toHaveBeenCalledTimes(1)
        expect(result.current.items.map(value => value.item.id)).toEqual(range(100, 399).map(value => value.item.id))
        expect(result.current.hasNewer).toBe(true)
        await act(async () => { await result.current.newer() })
        expect(result.current.items.map(value => value.item.id)).toEqual(range(101, 400).map(value => value.item.id))
        expect(result.current.hasNewer).toBe(false)
        expect(result.current.cursor).toBe('opaque-older-6')
        pages.set('latest', { data: range(352, 401).reverse(), nextCursor: 'older-live', backwardsCursor: 'forward-live' })
        pages.set('opaque-forward-400', { data: range(400, 401), nextCursor: null, backwardsCursor: 'opaque-reverse-400' })
        await act(async () => { await result.current.latest() })
        expect(result.current.hasNewer).toBe(true)
        expect(result.current.items.at(-1)?.item.id).toBe('n-400')
        await act(async () => { await result.current.newer() })
        expect(api.getCodexNativeItems.mock.calls.filter(call => call[1] === 'opaque-forward-400')).toHaveLength(2)
        expect(result.current.items.at(-1)?.item.id).toBe('n-401')
        unmount()
    })

    it('continues past an invisible history gap after the retained top row leaves the native window', async () => {
        const visible = entry('retained-top')
        const olderVisible = entry('older-visible')
        const page = (index: number): NativePage<NativeItemEntry> => ({
            data: Array.from({ length: 50 }, (_, offset) => ({
                turnId: 'turn', item: { id: `hidden-${index}-${offset}`, type: 'reasoning', summary: [] },
            })),
            nextCursor: index === 7 ? 'older-visible' : `older-${index + 1}`,
        })
        const api = {
            getCodexNativeThread: vi.fn().mockResolvedValue({ thread: { id: 'invisible-gap' } }),
            getCodexNativeActiveTurn: vi.fn().mockResolvedValue({ activeTurn: null }),
            getCodexNativeItems: vi.fn(async (_id: string, cursor?: string) => {
                if (!cursor) return { data: [visible], nextCursor: 'older-1' }
                if (cursor === 'older-visible') return { data: [olderVisible], nextCursor: null }
                return page(Number(cursor.slice('older-'.length)))
            }),
            getCodexNativeTurnContext: vi.fn().mockResolvedValue({ data: [visible], nextCursor: 'older-1', backwardsCursor: null }),
            streamCodexNativeEvents: vi.fn(() => new Promise<void>(() => {})),
        }
        const { result, unmount } = renderHook(() => useNativeThread(api as unknown as ApiClient, 'invisible-gap'))
        await waitFor(() => expect(result.current.loading).toBe(false))
        for (let index = 1; index <= 6; index++) {
            await act(async () => { expect(await result.current.older()).not.toBeNull() })
        }
        expect(result.current.items).toHaveLength(300)
        expect(result.current.items.some(({ item }) => item.id === visible.item.id)).toBe(false)
        expect(projectNativeItems(result.current.items, []).messages).toEqual([])
        expect(result.current.cursor).toBe('older-7')
        expect(result.current.historyDirection).toBe('older')
        expect(result.current.canContinueHistoryEdge('older')).toBe(true)
        expect(result.current.canContinueHistoryEdge('newer')).toBe(false)
        await act(async () => { await result.current.older() })
        expect(result.current.cursor).toBe('older-visible')
        expect(result.current.canContinueHistoryEdge('older')).toBe(true)
        await act(async () => { await result.current.older() })
        expect(result.current.items[0]?.item.id).toBe(olderVisible.item.id)
        expect(result.current.historyDirection).toBe('older')
        expect(api.getCodexNativeTurnContext).not.toHaveBeenCalled()

        await act(async () => { await result.current.seekTurn('turn', visible.item.id, () => true) })
        expect(result.current.cursor).toBe('older-1')
        expect(result.current.historyDirection).toBeUndefined()
        expect(result.current.canContinueHistoryEdge('older')).toBe(false)
        unmount()
    })

    it('shares a slow prefetched page with boundary demand without publishing it early', async () => {
        const page = deferredPage()
        const nextPage = deferredPage()
        let emit!: (event: NativeEvent) => void
        const api = {
            getCodexNativeThread: vi.fn().mockResolvedValue({ thread: { id: 'prefetch-native' } }),
            getCodexNativeActiveTurn: vi.fn().mockResolvedValue({ activeTurn: { id: 'turn', status: 'inProgress' } }),
            getCodexNativeItems: vi.fn().mockResolvedValueOnce({ data: [entry('current')], nextCursor: 'opaque-neighbor' })
                .mockReturnValueOnce(page.promise).mockReturnValue(nextPage.promise),
            streamCodexNativeEvents: vi.fn((_id: string, _signal: AbortSignal, next: typeof emit) => { emit = next; return new Promise<void>(() => {}) }),
        }
        const { result, unmount } = renderHook(() => useNativeThread(api as unknown as ApiClient, 'prefetch-native'))
        await waitFor(() => expect(result.current.loading).toBe(false))
        let speculative!: Promise<void>
        act(() => { speculative = result.current.prefetch('older') })
        expect(result.current.items.map(value => value.item.id)).toEqual(['current'])
        expect(result.current.olderLoading).toBe(false)
        let demand!: ReturnType<typeof result.current.older>
        act(() => { demand = result.current.older() })
        act(() => { emit(start('answer')); emit({ method: 'item/agentMessage/delta', params: { turnId: 'turn', itemId: 'answer', delta: 'First' } }) })
        await act(async () => {
            page.resolve({ data: [entry('neighbor')], nextCursor: 'opaque-next-neighbor' })
            await speculative
            expect(await demand).not.toBeNull()
        })
        expect(api.getCodexNativeItems).toHaveBeenCalledTimes(3)
        expect(api.getCodexNativeItems).toHaveBeenLastCalledWith('prefetch-native', 'opaque-next-neighbor', 'desc', expect.any(AbortSignal), 'preview')
        expect(result.current.items.map(value => value.item.id)).toEqual(['neighbor', 'current', 'answer'])
        act(() => emit({ method: 'item/agentMessage/delta', params: { turnId: 'turn', itemId: 'answer', delta: ' reply' } }))
        await act(async () => {
            const next = result.current.older()
            nextPage.resolve({ data: [entry('next-neighbor')], nextCursor: null })
            expect(await next).not.toBeNull()
        })
        expect(api.getCodexNativeItems).toHaveBeenCalledTimes(3)
        expect(result.current.items.map(value => value.item.id)).toEqual(['next-neighbor', 'neighbor', 'current', 'answer'])
        expect(result.current.items.at(-1)?.item.text).toBe('First reply')
        unmount()
    })

    it('seeds a turn target with a full-thread context window and continues in both global directions', async () => {
        const range = (start: number, end: number) => Array.from({ length: end - start + 1 }, (_, i) => entry(`n-${start + i}`))
        const context = {
            data: range(301, 400).reverse(),
            nextCursor: 'opaque-before-301',
            backwardsCursor: null,
            newerResumeCursor: 'opaque-after-350',
        }
        let liveTail = 400
        const older = new Map<string, NativePage<ReturnType<typeof entry>>>(Array.from({ length: 8 }, (_, index) => {
            const first = 51 + index * 50
            return [`opaque-before-${first}`, {
                data: range(first - 50, first - 1).reverse(),
                nextCursor: first > 51 ? `opaque-before-${first - 50}` : null,
                backwardsCursor: `opaque-after-${first - 1}`,
            }] as const
        }))
        const newer = new Map<string, () => NativePage<ReturnType<typeof entry>>>(Array.from({ length: 9 }, (_, index) => {
            const after = 50 + index * 50
            return [`opaque-after-${after}`, () => ({
                data: range(after + 1, Math.min(after + 50, liveTail)),
                nextCursor: after + 50 < liveTail ? `opaque-after-${after + 50}` : null,
                backwardsCursor: `opaque-before-${after + 1}`,
            })] as const
        }))
        const api = {
            getCodexNativeThread: vi.fn().mockResolvedValue({ thread: { id: 'turn-jump' } }),
            getCodexNativeActiveTurn: vi.fn().mockResolvedValue({ activeTurn: null }),
            getCodexNativeTurnContext: vi.fn().mockResolvedValue(context),
            getCodexNativeItems: vi.fn(async (_id: string, cursor?: string, direction = 'desc') => {
                if (cursor === undefined) return { data: range(liveTail - 49, liveTail).reverse(), nextCursor: `opaque-before-${liveTail - 49}`, backwardsCursor: `opaque-after-${liveTail}` }
                const page = direction === 'asc' ? newer.get(cursor)?.() : older.get(cursor)
                if (!page) throw new Error(`Unexpected history cursor ${cursor}`)
                return page
            }),
            streamCodexNativeEvents: vi.fn(() => new Promise<void>(() => {})),
        }
        const { result, unmount } = renderHook(() => useNativeThread(api as unknown as ApiClient, 'turn-jump'))
        await waitFor(() => expect(result.current.loading).toBe(false))
        await act(async () => {
            expect(await result.current.seekTurn('selected-turn', 'n-350', entries => entries.some(value => value.item.id === 'n-350'))).toBe(true)
        })
        expect(api.getCodexNativeTurnContext).toHaveBeenCalledWith('turn-jump', 'selected-turn', 'n-350', expect.any(AbortSignal))
        expect(result.current.items.map(value => value.item.id)).toEqual(range(301, 400).map(value => value.item.id))
        expect(result.current.cursor).toBe('opaque-before-301')
        expect(result.current.newerCursor).toBe('opaque-after-350')
        expect(result.current.hasNewer).toBe(false)
        liveTail = 450
        await act(async () => { await result.current.latest() })
        expect(result.current.hasNewer).toBe(true)
        for (let page = 0; page < 5; page++) {
            await act(async () => { await result.current.older() })
        }
        expect(result.current.items.map(value => value.item.id)).toEqual(range(51, 350).map(value => value.item.id))
        await act(async () => { await result.current.newer() })
        await act(async () => { await result.current.newer() })
        expect(result.current.items.map(value => value.item.id)).toEqual(range(151, 450).map(value => value.item.id))
        await act(async () => { await result.current.older() })
        await act(async () => { await result.current.newer() })
        expect(result.current.items.map(value => value.item.id)).toEqual(range(151, 450).map(value => value.item.id))
        expect(api.getCodexNativeItems).toHaveBeenCalledWith('turn-jump', 'opaque-before-301', 'desc', expect.any(AbortSignal), 'preview')
        expect(api.getCodexNativeItems).toHaveBeenCalledWith('turn-jump', 'opaque-after-350', 'asc', expect.any(AbortSignal), 'preview')
        expect(api.getCodexNativeItems.mock.calls.filter(call => call[1] === undefined)).toHaveLength(2)
        unmount()
    })

    it('keeps forward reading available when a shared end-page request predates a live update', async () => {
        const page = deferredPage()
        let event!: (value: NativeEvent) => void
        const api = {
            getCodexNativeThread: vi.fn().mockResolvedValue({ thread: { id: 'moving-end' } }),
            getCodexNativeActiveTurn: vi.fn().mockResolvedValue({ activeTurn: null }),
            getCodexNativeItems: vi.fn().mockResolvedValueOnce({ data: [entry('current')], nextCursor: null, backwardsCursor: 'opaque-after-current' })
                .mockReturnValueOnce(page.promise).mockResolvedValue({ data: [entry('arrived')], nextCursor: null }),
            streamCodexNativeEvents: vi.fn((_id: string, _signal: AbortSignal, onEvent: typeof event) => { event = onEvent; return new Promise<void>(() => {}) }),
        }
        const { result, unmount } = renderHook(() => useNativeThread(api as unknown as ApiClient, 'moving-end'))
        await waitFor(() => expect(result.current.loading).toBe(false))
        let warm!: Promise<void>
        let demand!: ReturnType<typeof result.current.newer>
        act(() => { warm = result.current.prefetch('newer'); demand = result.current.newer() })
        act(() => event({ method: 'item/completed', params: { item: entry('arrived').item } }))
        await act(async () => {
            page.resolve({ data: [], nextCursor: null })
            await warm
            expect((await demand)?.hasMore).toBe(true)
        })
        expect(result.current.hasNewer).toBe(true)
        await act(async () => {
            expect((await result.current.newer())?.hasMore).toBe(false)
            event({ method: 'turn/started', params: { threadId: 'moving-end', turn: { id: 'turn', status: 'inProgress' } } })
            event({ method: 'item/started', params: { threadId: 'moving-end', turnId: 'turn', item: entry('live-after-page').item } })
        })
        expect(result.current.items.slice(-2).map(({ item }) => item.id)).toEqual(['arrived', 'live-after-page'])
        expect(result.current.historyDirection).toBe('newer')
        expect(result.current.hasNewer).toBe(false)
        unmount()
    })

    it('keeps a bounded reading window across file-preview remounts and can still return to latest', async () => {
        const api = {
            getCodexNativeThread: vi.fn().mockResolvedValue({ thread: { id: 'cached-native' } }),
            getCodexNativeActiveTurn: vi.fn().mockResolvedValue({ activeTurn: null }),
            getCodexNativeItems: vi.fn().mockResolvedValueOnce({ data: [entry('tail')], nextCursor: 'opaque-older' })
                .mockResolvedValueOnce({ data: [entry('reading')], nextCursor: 'opaque-before-reading' })
                .mockResolvedValue({ data: [entry('new-tail')], nextCursor: 'new-cursor' }),
            streamCodexNativeEvents: vi.fn(() => new Promise<void>(() => {})),
        }
        const first = renderHook(() => useNativeThread(api as unknown as ApiClient, 'cached-native', true, 'native-cache-test'))
        await waitFor(() => expect(first.result.current.items).toHaveLength(1))
        await act(async () => { await first.result.current.older() })
        first.unmount()
        const second = renderHook(() => useNativeThread(api as unknown as ApiClient, 'cached-native', true, 'native-cache-test', true))
        await waitFor(() => expect(second.result.current.loading).toBe(false))
        expect(second.result.current.items.map(value => value.item.id)).toEqual(['reading', 'tail'])
        expect(second.result.current.cursor).toBe('opaque-before-reading')
        await act(async () => { await second.result.current.latest(true) })
        expect(second.result.current.items.map(value => value.item.id)).toEqual(['new-tail'])
        second.unmount()
    })

    it('prevents an obsolete seek from replacing a newer Return latest request', async () => {
        const page = deferredPage()
        const api = {
            getCodexNativeThread: vi.fn().mockResolvedValue({ thread: { id: 'native' } }),
            getCodexNativeActiveTurn: vi.fn().mockResolvedValue({ activeTurn: null }),
            getCodexNativeItems: vi.fn().mockResolvedValueOnce({ data: [entry('initial')], nextCursor: 'older' })
                .mockReturnValueOnce(page.promise).mockResolvedValue({ data: [entry('latest')], nextCursor: null }),
            streamCodexNativeEvents: vi.fn(() => new Promise<void>(() => {})),
        }
        const { result, unmount } = renderHook(() => useNativeThread(api as unknown as ApiClient, 'native'))
        await waitFor(() => expect(result.current.loading).toBe(false))
        let seeking!: Promise<boolean>
        act(() => { seeking = result.current.seek('opaque-seek', () => true) })
        await act(async () => { await result.current.latest(true) })
        await act(async () => { page.resolve({ data: [entry('obsolete')], nextCursor: 'obsolete' }); expect(await seeking).toBe(false) })
        expect(result.current.items.map(value => value.item.id)).toEqual(['latest'])
        unmount()
    })

    it('keeps the current window when closing the outline cancels a pending seek', async () => {
        const page = deferredPage()
        const accepts = vi.fn(() => true)
        const api = {
            getCodexNativeThread: vi.fn().mockResolvedValue({ thread: { id: 'native' } }),
            getCodexNativeActiveTurn: vi.fn().mockResolvedValue({ activeTurn: null }),
            getCodexNativeItems: vi.fn().mockResolvedValueOnce({ data: [entry('reading')], nextCursor: 'current-cursor' })
                .mockResolvedValue({ data: [entry('fresh-tail')], nextCursor: 'tail-cursor' }),
            getCodexNativeTurnContext: vi.fn().mockReturnValue(page.promise),
            streamCodexNativeEvents: vi.fn(() => new Promise<void>(() => {})),
        }
        const { result, unmount } = renderHook(() => useNativeThread(api as unknown as ApiClient, 'native'))
        await waitFor(() => expect(result.current.loading).toBe(false))
        let seeking!: Promise<boolean>
        act(() => { seeking = result.current.seekTurn('selected-turn', 'selected-item', accepts) })
        const signal = api.getCodexNativeTurnContext.mock.calls[0][3] as AbortSignal
        act(() => { result.current.cancelOlder() })
        expect(signal.aborted).toBe(true)
        expect(result.current.olderLoading).toBe(false)
        await act(async () => { page.resolve({ data: [entry('cancelled')], nextCursor: 'cancelled-cursor' }); expect(await seeking).toBe(false) })
        expect(accepts).not.toHaveBeenCalled()
        expect(result.current.items.map(value => value.item.id)).toEqual(['reading'])
        expect(result.current.cursor).toBe('current-cursor')
        await act(async () => { await result.current.latest() })
        expect(result.current.items.map(value => value.item.id)).toEqual(['fresh-tail'])
        expect(result.current.loading).toBe(false)
        unmount()
    })
    it('discards an older page that finishes after Return latest replaces the window', async () => {
        const olderPage = deferredPage()
        const latestPage = deferredPage()
        const beforeApply = vi.fn(() => true)
        const api = {
            getCodexNativeThread: vi.fn().mockResolvedValue({ thread: { id: 'native' } }),
            getCodexNativeActiveTurn: vi.fn().mockResolvedValue({ activeTurn: null }),
            getCodexNativeItems: vi.fn().mockResolvedValueOnce({ data: [entry('initial')], nextCursor: 'older-cursor' })
                .mockReturnValueOnce(olderPage.promise).mockReturnValueOnce(latestPage.promise),
            streamCodexNativeEvents: vi.fn(() => new Promise<void>(() => {})),
        }
        const { result, unmount } = renderHook(() => useNativeThread(api as unknown as ApiClient, 'native'))
        await waitFor(() => expect(result.current.cursor).toBe('older-cursor'))
        let pendingOlder!: ReturnType<typeof result.current.older>
        act(() => { pendingOlder = result.current.older(beforeApply) })
        expect(result.current.olderLoading).toBe(true)
        let pendingLatest!: Promise<void>
        act(() => { pendingLatest = result.current.latest(true) })
        expect(result.current.olderLoading).toBe(false)
        await act(async () => { latestPage.resolve({ data: [entry('latest')], nextCursor: 'latest-cursor' }); await pendingLatest })
        await act(async () => { olderPage.resolve({ data: [entry('stale-older')], nextCursor: 'stale-cursor' }); expect(await pendingOlder).toBeNull() })
        expect(result.current.items.map(value => value.item.id)).toEqual(['latest'])
        expect(result.current.cursor).toBe('latest-cursor')
        expect(result.current.hasNewer).toBe(false)
        expect(result.current.olderLoading).toBe(false)
        expect(beforeApply).not.toHaveBeenCalled()
        unmount()
    })

    it('lets Return latest supersede an in-flight background refresh while browsing history', async () => {
        const backgroundPage = deferredPage()
        const resetPage = deferredPage()
        const api = {
            getCodexNativeThread: vi.fn().mockResolvedValue({ thread: { id: 'native' } }),
            getCodexNativeActiveTurn: vi.fn().mockResolvedValue({ activeTurn: null }),
            getCodexNativeItems: vi.fn().mockResolvedValueOnce({ data: [entry('initial')], nextCursor: 'older-cursor' })
                .mockResolvedValueOnce({ data: [entry('older')], nextCursor: 'history-cursor' })
                .mockResolvedValueOnce({ data: [entry('warmed')], nextCursor: null })
                .mockReturnValueOnce(backgroundPage.promise).mockReturnValueOnce(resetPage.promise),
            streamCodexNativeEvents: vi.fn(() => new Promise<void>(() => {})),
        }
        const { result, unmount } = renderHook(() => useNativeThread(api as unknown as ApiClient, 'native'))
        await waitFor(() => expect(result.current.cursor).toBe('older-cursor'))
        await act(async () => { await result.current.older() })
        let background!: Promise<void>
        let reset!: Promise<void>
        act(() => { background = result.current.latest() })
        act(() => { reset = result.current.latest(true) })
        expect(api.getCodexNativeItems).toHaveBeenCalledTimes(5)
        expect(api.getCodexNativeItems).toHaveBeenNthCalledWith(3, 'native', 'history-cursor', 'desc', expect.any(AbortSignal), 'preview')
        await act(async () => { resetPage.resolve({ data: [entry('reset-tail')], nextCursor: 'reset-cursor' }); await reset })
        await act(async () => { backgroundPage.resolve({ data: [entry('stale-background')], nextCursor: 'stale-cursor' }); await background })
        expect(result.current.items.map(value => value.item.id)).toEqual(['reset-tail'])
        expect(result.current.cursor).toBe('reset-cursor')
        expect(result.current.hasNewer).toBe(false)
        expect(result.current.loading).toBe(false)
        unmount()
    })

    it('loads metadata independently, follows opaque older cursors, and releases the selected subscription', async () => {
        let resolveItems!: (value: unknown) => void
        const signal: AbortSignal[] = []
        const api = {
            getCodexNativeThread: vi.fn().mockResolvedValue({ thread: { id: 'native', status: { type: 'idle' } } }),
            getCodexNativeActiveTurn: vi.fn().mockResolvedValue({ activeTurn: null }),
            getCodexNativeItems: vi.fn().mockImplementationOnce(() => new Promise(resolve => { resolveItems = resolve }))
                .mockResolvedValueOnce({ data: [entry('older')], nextCursor: null }),
            streamCodexNativeEvents: vi.fn((_id: string, abort: AbortSignal) => { signal.push(abort); return new Promise<void>(() => {}) }),
        }
        const { result, unmount } = renderHook(() => useNativeThread(api as unknown as ApiClient, 'native'))
        await waitFor(() => expect(result.current.detail.thread).toBeDefined())
        expect(result.current.loading).toBe(true)
        await act(async () => resolveItems({ data: [entry('latest')], nextCursor: 'opaque-cursor' }))
        await act(async () => { await result.current.older() })
        expect(api.getCodexNativeItems).toHaveBeenLastCalledWith('native', 'opaque-cursor', 'desc', expect.any(AbortSignal), 'preview')
        expect(result.current.items.map(value => value.item.id)).toEqual(['older', 'latest'])
        unmount()
        expect(signal[0].aborted).toBe(true)
    })

    it('coalesces wakeups around a slow-reader reconnect and resumes the replayed prefix on the next frame', async () => {
        vi.useFakeTimers()
        let emit!: (event: NativeEvent) => void
        let close!: () => void
        const gap = deferredPage()
        const api = {
            getCodexNativeThread: vi.fn().mockResolvedValue({}),
            getCodexNativeActiveTurn: vi.fn().mockResolvedValue({ activeTurn: { id: 'turn', status: 'inProgress' } }),
            getCodexNativeItems: vi.fn().mockResolvedValueOnce({ data: [entry('before')], nextCursor: 'stale' })
                .mockReturnValueOnce(gap.promise).mockResolvedValue({ data: [], nextCursor: null }),
            streamCodexNativeEvents: (_: string, __: AbortSignal, next: typeof emit) => {
                emit = next
                return new Promise<void>(resolve => { close = resolve })
            },
        }
        const { result, unmount } = renderHook(() => useNativeThread(api as unknown as ApiClient, 'overflow'))
        const wake = () => document.dispatchEvent(new Event('visibilitychange'))
        const ready = () => emit({ method: 'hapi/ready', params: {} })
        const delta = (delta: string) => emit({ method: 'item/agentMessage/delta', params: { turnId: 'turn', itemId: 'reply', delta } })
        try {
            await act(async () => {
                ready()
                emit(start('reply', 'first'))
                delta(' part')
                wake()
                emit({ method: 'hapi/disconnected', params: { reason: 'slow_consumer' } })
                close()
            })
            expect(result.current.connected).toBe(false)
            expect(result.current.items.at(-1)?.item.text).toBe('first part')
            await act(async () => { wake(); await vi.advanceTimersByTimeAsync(2000) })
            expect(api.getCodexNativeItems).toHaveBeenCalledTimes(1)
            await act(async () => {
                emit(start('reply', 'first part missed'))
                ready()
                wake()
                delta(' and')
                delta(' more')
                await vi.advanceTimersByTimeAsync(20)
            })
            expect(result.current.items.at(-1)?.item.text).toBe('first part missed and more')
            await act(async () => { expect(await result.current.older()).toBeNull() })
            await act(async () => { gap.resolve({ data: [entry('after')], nextCursor: 'fresh' }) })
            await act(async () => { wake(); await vi.advanceTimersByTimeAsync(1000) })
            expect(result.current.cursor).toBe('fresh')
            expect(result.current.items.map(value => value.item.text)).toEqual(['after', 'first part missed and more'])
            expect(api.getCodexNativeItems).toHaveBeenCalledTimes(2)
            expect(api.getCodexNativeThread).toHaveBeenCalledTimes(2)
            expect(api.getCodexNativeActiveTurn).toHaveBeenCalledTimes(2)
        } finally {
            unmount()
            vi.useRealTimers()
        }
    })

    it('retires both stale cursors and retries a failed gap read once', async () => {
        vi.useFakeTimers()
        let emit!: (event: NativeEvent) => void
        const api = {
            getCodexNativeThread: async () => ({}),
            getCodexNativeActiveTurn: async () => ({ activeTurn: null }),
            getCodexNativeItems: vi.fn()
                .mockResolvedValueOnce({ data: [entry('prior')], nextCursor: 'old', backwardsCursor: 'old-back' })
                .mockRejectedValueOnce(new Error('temporarily unavailable'))
                .mockResolvedValue({ data: [entry('fresh')], nextCursor: 'new', backwardsCursor: 'new-back' }),
            streamCodexNativeEvents: vi.fn().mockResolvedValueOnce(undefined).mockImplementation(
                (_: string, __: AbortSignal, next: typeof emit) => { emit = next; return new Promise<void>(() => {}) }),
        }
        const { result, unmount } = renderHook(() => useNativeThread(api as unknown as ApiClient, 'failed-gap'))
        try {
            await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
            await act(async () => emit({ method: 'hapi/ready', params: {} }))
            expect(result.current.items.at(-1)?.item.text).toBe('prior')
            expect([result.current.cursor, result.current.newerCursor]).toEqual([null, null])
            await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
            expect(api.getCodexNativeItems).toHaveBeenCalledTimes(3)
            expect(result.current.items.map(value => value.item.text)).toEqual(['fresh'])
            expect([result.current.cursor, result.current.newerCursor]).toEqual(['new', 'new-back'])
        } finally {
            unmount()
            vi.useRealTimers()
        }
    })

    it('keeps one follow-up for a completion during a wakeup read and never trims the final reply', async () => {
        vi.useFakeTimers()
        let emit!: (event: NativeEvent) => void
        const pending = deferredPage()
        const active = Promise.withResolvers<{ activeTurn: null }>()
        const row = { ...entry('reply'), completedAtMs: 5678 }
        const api = {
            getCodexNativeThread: async () => ({}),
            getCodexNativeActiveTurn: vi.fn().mockReturnValue(active.promise),
            getCodexNativeItems: vi.fn().mockResolvedValueOnce({ data: [], nextCursor: null })
                .mockReturnValueOnce(pending.promise).mockResolvedValue({ data: [row], nextCursor: 'final' }),
            streamCodexNativeEvents: (_: string, __: AbortSignal, next: typeof emit) => { emit = next; return new Promise<void>(() => {}) },
        }
        const { result, unmount } = renderHook(() => useNativeThread(api as unknown as ApiClient, 'final'))
        try {
            await act(async () => {
                emit({ method: 'hapi/ready', params: {} })
                document.dispatchEvent(new Event('visibilitychange'))
                await vi.advanceTimersByTimeAsync(800)
            })
            expect(api.getCodexNativeItems).toHaveBeenCalledTimes(2)
            await act(async () => {
                emit({ ...start('reply', 'reply text'), method: 'item/completed' })
                emit({ method: 'turn/completed', params: { turn: { id: 'turn', items: [start('reply', 'reply text!').params.item] } } })
                await vi.advanceTimersByTimeAsync(800)
                pending.resolve({ data: [row], nextCursor: 'stale' })
            })
            expect(api.getCodexNativeItems).toHaveBeenCalledTimes(3)
            expect(result.current.cursor).toBe('final')
            expect(result.current.items.map(value => value.item.text)).toEqual(['reply text!'])
            expect(api.getCodexNativeActiveTurn).toHaveBeenCalledTimes(1)
            await act(async () => active.resolve({ activeTurn: null }))
            expect(api.getCodexNativeActiveTurn).toHaveBeenCalledTimes(2)
        } finally {
            unmount()
            vi.useRealTimers()
        }
    })

    it('resets latest items and cursor together after reconnect instead of bridging a missing range', async () => {
        let event!: (value: NativeEvent) => void
        const api = {
            getCodexNativeThread: vi.fn().mockResolvedValue({ thread: { id: 'native' } }),
            getCodexNativeActiveTurn: vi.fn().mockResolvedValue({ activeTurn: null }),
            getCodexNativeItems: vi.fn().mockResolvedValueOnce({ data: [entry('old-tail')], nextCursor: 'old-cursor' })
                .mockResolvedValue({ data: [entry('new-tail')], nextCursor: 'new-cursor' }),
            streamCodexNativeEvents: vi.fn((_id: string, _signal: AbortSignal, onEvent: typeof event) => { event = onEvent; return new Promise<void>(() => {}) }),
        }
        const { result, unmount } = renderHook(() => useNativeThread(api as unknown as ApiClient, 'native'))
        await waitFor(() => expect(result.current.items).toHaveLength(1))
        act(() => event({ method: 'hapi/ready', params: { requests: [] } }))
        await waitFor(() => expect(result.current.cursor).toBe('new-cursor'), { timeout: 2000 })
        expect(result.current.items.map(value => value.item.id)).toEqual(['new-tail'])
        unmount()
    })
})
