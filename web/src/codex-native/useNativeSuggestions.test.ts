import { renderHook, waitFor } from '@testing-library/react'
import { useActiveSuggestions } from '@/hooks/useActiveSuggestions'
import { expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import { useNativeSuggestions } from './useNativeSuggestions'
import type { SessionSummary } from '@/types/api'

it('cancels obsolete native suggestions without publishing their results', async () => {
    const requests: Array<{
        signal: AbortSignal
        resolve: (value: { suggestions: { key: string; text: string; label: string }[] }) => void
    }> = []
    const api = {
        getCodexNativeSuggestions: (_id: string, _query: string, signal: AbortSignal) =>
            new Promise((resolve) => requests.push({ signal, resolve })),
    } as unknown as ApiClient
    const { result, rerender, unmount } = renderHook((query: string) =>
        useActiveSuggestions(query, useNativeSuggestions(api, 'thread')), { initialProps: '@o' })
    await waitFor(() => expect(requests).toHaveLength(1))
    rerender('@new')
    await waitFor(() => expect(requests).toHaveLength(2))
    expect(requests[0].signal.aborted).toBe(true)
    requests[0].resolve({ suggestions: [{ key: 'old', text: 'old', label: 'old' }] })
    requests[1].resolve({ suggestions: [{ key: 'new', text: 'new', label: 'new' }] })
    await waitFor(() => expect(result.current[0]).toEqual([{ key: 'new', text: 'new', label: 'new' }]))
    unmount()
    expect(requests[1].signal.aborted).toBe(true)
})

it('offers mapped peers before remote files and keeps equal thread IDs on different hosts distinct', async () => {
    const current = { id: 'codex-native:windows:same', active: true, updatedAt: 1, hasConversationContent: true, metadata: { name: 'Current', flavor: 'codex', nativeCodex: { endpointId: 'windows', threadId: 'same' } } } as SessionSummary
    const peer = { ...current, id: 'codex-native:wsl:same', metadata: { ...current.metadata, name: 'WSL peer', nativeCodex: { endpointId: 'wsl', threadId: 'same' } } } as SessionSummary
    const unknown = { ...peer, id: 'codex-native:unmapped:other', metadata: { ...peer.metadata, nativeCodex: { endpointId: 'unmapped', threadId: 'other' } } } as SessionSummary
    let finish!: () => void
    const wait = new Promise<void>(resolve => { finish = resolve })
    const api = {
        getCodexNativeSuggestions: async () => {
            await wait
            return { suggestions: [{ key: 'file' }] }
        },
    } as unknown as ApiClient
    const { result } = renderHook(() => useNativeSuggestions(api, 'same', {
        endpointId: 'windows', sessions: [current, peer, unknown], endpoints: [
            { id: 'windows', label: 'Windows', address: 'local', source: 'env', desktopHostId: 'local' },
            { id: 'wsl', label: 'WSL', address: 'remote', source: 'env', desktopHostId: 'wsl:Ubuntu' },
        ],
    }))
    const publish = vi.fn()
    const local = await result.current('@', { publish, signal: new AbortController().signal })
    expect(local).toEqual([
        expect.objectContaining({ group: 'threads', sessionMention: { id: peer.id, title: 'WSL peer' } }),
    ])
    finish()
    await waitFor(() => expect(publish).toHaveBeenCalledWith([...local, { key: 'file' }]))
})
