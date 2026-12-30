import { act, cleanup, render, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query'
import { afterEach, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import type { NativeEvent } from './types'
import { NativeSessionCatalog } from './NativeSessionCatalog'
import { queryKeys } from '@/lib/query-keys'

afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks() })

it('scopes catalog events and refreshes an open importer when a new thread starts its first turn', async () => {
    let receive: (event: NativeEvent) => void = () => {}
    const api = {
        getConversationCacheScope: () => ({ key: 'user' }),
        getCodexNativeEndpoints: vi.fn().mockResolvedValue({ endpoints: [{ id: 'one' }] }),
        streamCodexNativeCatalog: vi.fn((_id: string, _signal: AbortSignal, callback: (event: NativeEvent) => void) => { receive = callback; return new Promise<void>(() => {}) }),
    }
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
    client.setQueryData(queryKeys.sessions, { sessions: [{ id: 'known', metadata: { nativeCodex: { endpointId: 'one', threadId: 'tracked' } } }] })
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    render(<QueryClientProvider client={client}><NativeSessionCatalog api={api as unknown as ApiClient} /></QueryClientProvider>)
    await waitFor(() => expect(api.streamCodexNativeCatalog).toHaveBeenCalledTimes(1))
    vi.useFakeTimers()
    act(() => { receive({ method: 'hapi/heartbeat', params: {} }); receive({ method: 'thread/status/changed', params: { threadId: 'not-tracked' } }) })
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    expect(invalidate).not.toHaveBeenCalled()
    act(() => {
        receive({ method: 'hapi/activity', params: { threadId: 'tracked', at: 250 } })
        receive({ method: 'hapi/activity', params: { threadId: 'tracked', at: 200 } })
    })
    expect(client.getQueryData<{ sessions: Array<{ lastActivityAt?: number }> }>(queryKeys.sessions)?.sessions[0]?.lastActivityAt).toBe(250)
    expect(invalidate).not.toHaveBeenCalled()
    act(() => receive({ method: 'thread/status/changed', params: { threadId: 'tracked' } }))
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    expect(invalidate).toHaveBeenCalledTimes(1)
    expect(invalidate).toHaveBeenLastCalledWith({ queryKey: queryKeys.sessions })
    invalidate.mockClear()
    act(() => receive({ method: 'project/changed', params: { projectId: 'project' } }))
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    expect(invalidate.mock.calls.some(([filters]) => filters?.queryKey?.[0] === 'codex-native-catalog' && filters.queryKey[2] === 'one')).toBe(true)
    const key = ['codex-native-catalog', 'user', 'one', 'members', 'recent']
    const empty = { pages: [{ data: [] }] }
    const indexed = { pages: [{ data: [{ id: 'draft' }] }] }
    client.setQueryData(key, empty)
    const read = vi.fn().mockResolvedValueOnce(empty).mockResolvedValue(indexed)
    const stop = new QueryObserver(client, { queryKey: key, queryFn: read, staleTime: Infinity }).subscribe(() => {})
    act(() => receive({ method: 'thread/status/changed', params: { threadId: 'draft', status: { type: 'active' } } }))
    await act(async () => { await vi.advanceTimersByTimeAsync(1200) })
    expect(client.getQueryData(key)).toEqual(indexed)
    expect(read).toHaveBeenCalledTimes(2)
    stop()
    client.clear()
})

it('batches snapshots across endpoints while retaining later and differently scoped updates', async () => {
    const listeners = new Map<string, (event: NativeEvent) => void>()
    const api = {
        getConversationCacheScope: () => ({ key: 'user' }),
        getCodexNativeEndpoints: async () => ({ endpoints: [{ id: 'one' }, { id: 'two' }] }),
        streamCodexNativeCatalog: (id: string, _signal: AbortSignal, callback: (event: NativeEvent) => void) => {
            listeners.set(id, callback)
            return new Promise<void>(() => {})
        },
    }
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
    const read = vi.fn().mockResolvedValue({ sessions: [] })
    client.setQueryData(queryKeys.sessions, { sessions: [] })
    const stop = new QueryObserver(client, { queryKey: queryKeys.sessions, queryFn: read, staleTime: Infinity }).subscribe(() => {})
    const view = render(<QueryClientProvider client={client}><NativeSessionCatalog api={api as unknown as ApiClient} /></QueryClientProvider>)
    await waitFor(() => expect(listeners.size).toBe(2))
    vi.useFakeTimers()
    for (const emit of listeners.values()) {
        emit({ method: 'hapi/catalogReady', params: {} })
        emit({ method: 'hapi/catalogReconciled', params: {} })
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(110) })
    expect(read).toHaveBeenCalledTimes(1)

    const members = (id: string) => ['codex-native-catalog', 'user', 'one', 'members', id]
    for (const id of ['first', 'second', 'other']) client.setQueryData(members(id), { pages: [] })
    const emit = listeners.get('one')!
    emit({ method: 'thread/started', params: { projectId: 'first', threadId: 'a' } })
    emit({ method: 'thread/started', params: { projectId: 'second', threadId: 'b' } })
    listeners.get('two')!({ method: 'hapi/catalogReconciled', params: {} })
    await act(async () => { await vi.advanceTimersByTimeAsync(110) })
    expect(read).toHaveBeenCalledTimes(2)
    expect(client.getQueryState(members('first'))?.isInvalidated).toBe(true)
    expect(client.getQueryState(members('second'))?.isInvalidated).toBe(true)
    expect(client.getQueryState(members('other'))?.isInvalidated).toBe(false)

    emit({ method: 'hapi/catalogReady', params: {} })
    view.unmount()
    await vi.advanceTimersByTimeAsync(110)
    expect(read).toHaveBeenCalledTimes(2)
    stop()
    client.clear()
})
