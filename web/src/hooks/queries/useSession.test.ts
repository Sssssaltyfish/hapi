import { createElement, type ReactNode } from 'react'
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import type { ApiClient } from '@/api/client'
import type { Session } from '@/types/api'
import { observeSessionDetail, readSessionWithLiveUpdates } from '@/lib/sessionDetailRead'
import { queryKeys } from '@/lib/query-keys'
import { describe, expect, it, vi } from 'vitest'
import { useSession, isSessionNotFoundError, SESSION_DETAIL_STALE_TIME_MS } from './useSession'

describe('isSessionNotFoundError', () => {
    it('matches hub 404 session responses', () => {
        expect(isSessionNotFoundError(new Error('HTTP 404 Not Found: {"error":"Session not found"}'))).toBe(true)
    })

    it('does not match unrelated errors', () => {
        expect(isSessionNotFoundError(new Error('HTTP 500 Internal Server Error'))).toBe(false)
        expect(isSessionNotFoundError(null)).toBe(false)
    })
})

describe('SESSION_DETAIL_STALE_TIME_MS', () => {
    // SSE patches the cache directly on session-updated events, so the REST
    // endpoint is just a cold-start / reconnect-recovery path.  A long staleTime
    // suppresses focus-refetch and remount-refetch storms — primary lever for
    // the refetch-storm fix (tiann/hapi#884).
    it('is set to a value that suppresses focus/mount refetches', () => {
        expect(SESSION_DETAIL_STALE_TIME_MS).toBeGreaterThanOrEqual(10_000)
    })
})

it('shares a cold read while offline and retries a stalled refresh without requiring re-entry', async () => {
    vi.useFakeTimers()
    const online = onlineManager.isOnline()
    onlineManager.setOnline(false)
    const client = new QueryClient()
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children)
    const getSession = vi.fn((_id: string, _signal: AbortSignal) => new Promise<never>(() => {}))
    const api = { getSession } as unknown as ApiClient
    const view = renderHook(() => [useSession(api, 'test'), useSession(api, 'test')], { wrapper })
    try {
        expect(getSession).toHaveBeenCalledTimes(1)
        await act(async () => { await vi.advanceTimersByTimeAsync(16_100) })
        expect(getSession.mock.calls[0][1].aborted).toBe(true)
        expect(getSession).toHaveBeenCalledTimes(2)
        await act(async () => { await vi.advanceTimersByTimeAsync(15_100) })
        view.rerender()
        expect(view.result.current[0].isLoading).toBe(false)
        expect(view.result.current[0].error).toMatch(/timed out/)
    } finally {
        view.unmount()
        client.clear()
        onlineManager.setOnline(online)
        vi.useRealTimers()
    }
})

it('rechecks changed background tasks but accepts identical lists from different transports', async () => {
    const client = new QueryClient()
    const task = { id: 'task', type: 'test', description: 'working' }
    for (const description of ['working', 'finishing']) {
        const read = vi.fn(async () => {
            observeSessionDetail(client, 's', { backgroundTasks: [{ ...task, description }] })
            return { session: { id: 's', active: true, backgroundTasks: [task] } as Session }
        })
        await readSessionWithLiveUpdates(client, 's', read)
        expect(read).toHaveBeenCalledTimes(description === task.description ? 1 : 2)
    }
})

it('checks a cached disconnected session on entry and keeps a newer reconnect during the fetch', async () => {
    const client = new QueryClient()
    const key = queryKeys.session('test')
    const offline = { id: 'test', active: false, activeAt: 10, thinking: false, thinkingAt: 10, metadataVersion: 0, metadata: null } as Session
    client.setQueryData(key, { session: offline })
    let resolve!: (value: { session: Session }) => void
    const getSession = vi.fn(() => new Promise<{ session: Session }>(done => { resolve = done }))
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children)
    const view = renderHook(() => useSession({ getSession } as unknown as ApiClient, 'test'), { wrapper })
    expect(view.result.current.isFetching).toBe(true)
    expect(getSession).toHaveBeenCalledTimes(1)
    await act(async () => {
        observeSessionDetail(client, 'test', { active: true, thinking: true, activeAt: 20 })
        client.setQueryData(key, { session: { ...offline, active: true, thinking: true, thinkingAt: 20, activeAt: 20 } })
        resolve({ session: { ...offline, activeTurnStartedAt: 15 } })
    })
    await waitFor(() => expect(view.result.current.isFetching).toBe(false))
    expect(view.result.current.session).toMatchObject({ active: true, thinking: true, activeAt: 20, activeTurnStartedAt: 15 })
    view.unmount()
    client.clear()
})

it('preserves an archive metadata patch even when its liveness clock is unchanged', async () => {
    const client = new QueryClient()
    const key = queryKeys.session('archive-race')
    const offline = { id: 'archive-race', active: false, activeAt: 10, metadataVersion: 1, metadata: null } as Session
    client.setQueryData(key, { session: offline })
    let resolve!: (value: { session: Session }) => void
    const api = { getSession: () => new Promise(done => { resolve = done }) } as unknown as ApiClient
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children)
    const view = renderHook(() => useSession(api, 'archive-race'), { wrapper })
    await act(async () => {
        client.setQueryData(key, { session: { ...offline, metadataVersion: 2, metadata: { lifecycleState: 'archived' } } })
        resolve({ session: offline })
    })
    await waitFor(() => expect(view.result.current.isFetching).toBe(false))
    expect(view.result.current.session).toMatchObject({ metadataVersion: 2, metadata: { lifecycleState: 'archived' } })
    view.unmount()
    client.clear()
})

it.each([true, false])('keeps equal-time expiry over a live snapshot (cached active=%s)', async cachedActive => {
    const client = new QueryClient()
    const key = queryKeys.session('expiry')
    const active = { id: 'expiry', active: true, activeAt: 10, thinking: true, metadataVersion: 0 } as Session
    client.setQueryData(key, { session: { ...active, active: cachedActive } }, { updatedAt: 1 })
    let resolve!: (value: { session: Session }) => void
    const getSession = vi.fn().mockImplementationOnce(() => new Promise(done => { resolve = done }))
        .mockResolvedValue({ session: { ...active, active: false, thinking: false, activeTurnStartedAt: null } })
    const api = { getSession } as unknown as ApiClient
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children)
    const view = renderHook(() => useSession(api, 'expiry'), { wrapper })
    await act(async () => {
        observeSessionDetail(client, 'expiry', { active: false, activeAt: 10, thinking: false, activeTurnStartedAt: null })
        client.setQueryData(key, { session: { ...active, active: false, thinking: false } })
        resolve({ session: { ...active, activeTurnStartedAt: 9 } })
    })
    await waitFor(() => expect(view.result.current.isFetching).toBe(false))
    expect(view.result.current.session).toMatchObject({ active: false, thinking: false, activeAt: 10, activeTurnStartedAt: null })
    expect(getSession).toHaveBeenCalledTimes(2)
    view.unmount()
    client.clear()
})

it('does not resurrect a stopped session from its pre-expiry heartbeat replay', async () => {
    const client = new QueryClient()
    const key = queryKeys.session('replay')
    const offline = { id: 'replay', active: false, activeAt: 10, thinking: false, metadataVersion: 0 } as Session
    client.setQueryData(key, { session: offline })
    let resolve!: (value: { session: Session }) => void
    const getSession = vi.fn().mockImplementationOnce(() => new Promise(done => { resolve = done })).mockResolvedValue({ session: offline })
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children)
    const view = renderHook(() => useSession({ getSession } as unknown as ApiClient, 'replay'), { wrapper })
    await act(async () => { observeSessionDetail(client, 'replay', { active: true, thinking: true, activeAt: 10 }); resolve({ session: offline }) })
    await waitFor(() => expect(view.result.current.isFetching).toBe(false))
    expect(getSession).toHaveBeenCalledTimes(2)
    expect(view.result.current.session).toMatchObject({ active: false, thinking: false })
    view.unmount(); client.clear()
})

it('does not let a replayed queued-turn event reopen a stopped turn', async () => {
    const client = new QueryClient()
    const result = await readSessionWithLiveUpdates(client, 'stopped', async () => {
        observeSessionDetail(client, 'stopped', { thinking: true, activeTurnStartedAt: 1, updatedAt: 1 })
        return { session: { id: 'stopped', active: false, activeAt: 1, thinking: false, activeTurnStartedAt: null } as Session }
    })
    expect(result.session).toMatchObject({ active: false, thinking: false, activeTurnStartedAt: null })
})

it('verifies a connected idle snapshot after a delayed queued-turn patch, even on repeated replay', async () => {
    const client = new QueryClient()
    const idle = { id: 'idle', active: true, activeAt: 10, thinking: false, activeTurnStartedAt: null } as Session
    const read = vi.fn(async () => {
        observeSessionDetail(client, 'idle', { thinking: true, activeTurnStartedAt: 9, updatedAt: 9 })
        return { session: idle }
    })
    const result = await readSessionWithLiveUpdates(client, 'idle', read)
    expect(read).toHaveBeenCalledTimes(2)
    expect(result.session).toMatchObject({ active: true, thinking: false, activeTurnStartedAt: null })
})

it('orders overlapping runner updates by hub revision even when their clocks tie', async () => {
    const client = new QueryClient()
    const idle = { id: 'runner', active: true, activeAt: 10, thinking: false, thinkingAt: 10,
        activeTurnStartedAt: null, thinkingRevision: 4, hubGeneration: 'a' } as Session
    const working = { ...idle, thinking: true, activeTurnStartedAt: 10, thinkingRevision: 3 }
    const read = vi.fn(async () => {
        observeSessionDetail(client, idle.id, idle)
        observeSessionDetail(client, idle.id, working)
        return { session: working }
    })
    expect((await readSessionWithLiveUpdates(client, idle.id, read)).session).toMatchObject(idle)
    expect(read).toHaveBeenCalledTimes(1)
    const replay = await readSessionWithLiveUpdates(client, idle.id, async () => {
        observeSessionDetail(client, idle.id, working)
        return { session: idle }
    })
    expect(replay.session).toMatchObject(idle)
})

it('keeps a versioned queued start during a cold read without requiring an activeAt change', async () => {
    const client = new QueryClient()
    const queued = { thinking: true, thinkingConfirmed: false, thinkingRevision: 8, hubGeneration: 'a', activeTurnStartedAt: 20 }
    const read = vi.fn(async () => {
        observeSessionDetail(client, 'runner', queued)
        return { session: { id: 'runner', active: true, activeAt: 10, thinking: false, thinkingRevision: 7, hubGeneration: 'a' } as Session }
    })
    expect((await readSessionWithLiveUpdates(client, 'runner', read)).session).toMatchObject(queued)
    expect(read).toHaveBeenCalledTimes(1)
})
