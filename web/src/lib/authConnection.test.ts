import { describe, expect, it } from 'vitest'
import { authConnectionMessage } from './authConnection'

describe('authentication connection diagnostics', () => {
    it('prefers a hub response over the browser network hint', () => {
        expect(authConnectionMessage({ status: 503 }, false)).toContain('HTTP 503')
    })
    it('identifies an HTTP server failure without blaming the device', () => {
        expect(authConnectionMessage({ status: 503 }, true)).toContain('hub or its gateway is temporarily unavailable (HTTP 503)')
    })
    it('does not assign a side to a browser fetch failure', () => {
        expect(authConnectionMessage({}, true)).toBe('Cannot reach the hub. Check your connection or the hub\'s availability.')
    })
    it('makes a wrong endpoint diagnosable', () => {
        expect(authConnectionMessage({ status: 404 }, true)).toContain('HTTP 404. Check the hub URL')
    })
})

it('preserves the explicit Telegram configuration diagnostic', () => {
    expect(authConnectionMessage({ status: 503, diagnostic: 'Telegram authentication is disabled. Configure TELEGRAM_BOT_TOKEN.' }, true)).toBe('Telegram authentication is disabled. Configure TELEGRAM_BOT_TOKEN.')
})
