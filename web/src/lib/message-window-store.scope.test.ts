import { afterEach, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import type { DecryptedMessage, MessagesResponse } from '@/types/api'
import {
    getMessageWindowState,
    ingestIncomingMessages,
    invalidateMessageWindow,
    setMessageWindowScope,
    syncTailMessages,
} from './message-window-store'

const sessionId = 'shared-id'
const alice = { key: 'hub:alice', persistent: true }
const bob = { key: 'hub:bob', persistent: true }
const message: DecryptedMessage = {
    id: 'alice-message', seq: 1, localId: null, createdAt: 100, invokedAt: 100,
    content: { role: 'user', content: { type: 'text', text: 'from Alice' } }
}

afterEach(() => {
    setMessageWindowScope(null)
    sessionStorage.clear()
    vi.useRealTimers()
})

it('restores only the same account and saves pending work before switching keys', () => {
    vi.useFakeTimers()
    sessionStorage.setItem(`hapi:message-window:v2:${sessionId}`, JSON.stringify({ messages: [message] }))
    setMessageWindowScope(alice)
    expect(getMessageWindowState(sessionId).messages).toEqual([])
    ingestIncomingMessages(sessionId, [message, {
        ...message, id: 'pending', localId: 'pending', seq: null, invokedAt: null, status: 'sending'
    }])
    setMessageWindowScope(bob)
    vi.advanceTimersByTime(300)
    expect(getMessageWindowState(sessionId).messages).toEqual([])
    setMessageWindowScope({ ...alice, persistent: false })
    expect(getMessageWindowState(sessionId).messages).toEqual([])
    ingestIncomingMessages(sessionId, [{ ...message, id: 'anonymous' }])
    vi.advanceTimersByTime(300)
    setMessageWindowScope(alice)
    expect(getMessageWindowState(sessionId).messages.map(row => row.id)).toEqual(['alice-message', 'pending'])

    // A structural reset may still be in flight when auth changes. Only
    // the pending message can survive it, never the obsolete server row.
    invalidateMessageWindow(sessionId)
    setMessageWindowScope(bob)
    setMessageWindowScope(alice)
    expect(getMessageWindowState(sessionId).messages.map(row => row.id)).toEqual(['pending'])
})

it('rejects late responses even when the new principal has opened the same id', async () => {
    let complete!: (response: MessagesResponse) => void
    const response = new Promise<MessagesResponse>(resolve => { complete = resolve })
    const api = { getMessages: () => response } as unknown as ApiClient
    setMessageWindowScope(alice)
    const oldRequest = syncTailMessages(api, sessionId)
    setMessageWindowScope(bob)
    ingestIncomingMessages(sessionId, [{ ...message, id: 'bob-message' }])
    complete({
        messages: [message],
        page: {
            direction: 'latest', limit: 20, epoch: 0, reset: false, hasMore: false,
            nextBeforeAt: null, nextBeforeSeq: null, nextAfterAt: null, nextAfterSeq: null,
            snapshotHeadAt: 100, snapshotHeadSeq: 1
        }
    })
    await oldRequest
    expect(getMessageWindowState(sessionId).messages.map(row => row.id)).toEqual(['bob-message'])
})
