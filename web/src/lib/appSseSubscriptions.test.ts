import { describe, expect, it } from 'vitest'
import { getAppGlobalSseSubscription, getAppSessionSseSubscription } from './appSseSubscriptions'

describe('app SSE subscriptions', () => {
    it('requests global state without duplicating the chat stream', () => {
        expect(getAppGlobalSseSubscription()).toEqual({ all: true, stateOnly: true })
    })

    it('uses a session-scoped subscription only when a session is selected', () => {
        expect(getAppSessionSseSubscription(null)).toBeNull()
        expect(getAppSessionSseSubscription(undefined)).toBeNull()
        expect(getAppSessionSseSubscription('')).toBeNull()
        expect(getAppSessionSseSubscription('session-a')).toEqual({ sessionId: 'session-a' })
    })
})
