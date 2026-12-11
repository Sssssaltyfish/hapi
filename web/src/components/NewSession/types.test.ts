import { describe, expect, it } from 'vitest'
import { CLAUDE_EFFORT_OPTIONS, GROK_EFFORT_OPTIONS, MODEL_OPTIONS, isOpencodeReasoningEffortValid } from './types'

describe('Claude model options', () => {
    it('gets selectable model IDs from the runner', () => {
        expect(MODEL_OPTIONS.claude).toEqual([{ value: 'auto', label: 'Default' }])
    })
})

describe('Claude effort options', () => {
    it('matches supported effort presets in expected order', () => {
        expect(CLAUDE_EFFORT_OPTIONS).toEqual([
            { value: 'auto', label: 'Default' },
            { value: 'low', label: 'Low' },
            { value: 'medium', label: 'Medium' },
            { value: 'high', label: 'High' },
            { value: 'xhigh', label: 'XHigh' },
            { value: 'max', label: 'Max' },
        ])
    })
})

describe('Grok effort options', () => {
    it('offers only the effort levels supported by grok-4.5', () => {
        expect(GROK_EFFORT_OPTIONS).toEqual([
            { value: 'auto', label: 'Default' },
            { value: 'low', label: 'Low' },
            { value: 'medium', label: 'Medium' },
            { value: 'high', label: 'High' },
        ])
    })
})

describe('isOpencodeReasoningEffortValid', () => {
    it('accepts default always', () => {
        expect(isOpencodeReasoningEffortValid('default', ['low'])).toBe(true)
        expect(isOpencodeReasoningEffortValid('default', null)).toBe(true)
    })

    it('validates against dynamic variants when loaded', () => {
        expect(isOpencodeReasoningEffortValid('low', ['low', 'high', 'max'])).toBe(true)
        expect(isOpencodeReasoningEffortValid('medium', ['low', 'high', 'max'])).toBe(false)
    })

    it('falls back to the static opencode list (xhigh excluded) when catalog is unavailable', () => {
        expect(isOpencodeReasoningEffortValid('medium', null)).toBe(true)
        expect(isOpencodeReasoningEffortValid('xhigh', null)).toBe(false)
        expect(isOpencodeReasoningEffortValid('max', null)).toBe(true)
    })
})
