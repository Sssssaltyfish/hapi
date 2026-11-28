import { describe, expect, it } from 'vitest'
import { parseModelFilter } from '@hapi/protocol/modelFilters'
import { filterModelOptions, matchesModelFilter } from './modelFilters'

describe('model filters', () => {
    it('matches a regular expression against either ID or name, ignoring case', () => {
        const { matcher } = parseModelFilter('^gemini-|-lite$')
        expect(matchesModelFilter('gemini-4-hydrogen-xhigh', 'Hydrogen', matcher)).toBe(true)
        expect(matchesModelFilter('claude-sonnet-5-5', 'Sonnet', matcher)).toBe(false)
        expect(matchesModelFilter('opaque-id', 'Model-Lite', matcher)).toBe(true)
    })

    it('rejects unsupported syntax and bounds rule size', () => {
        expect(parseModelFilter('(?=pro)').error).toBe('syntax')
        expect(parseModelFilter(String.raw`(a)\1`).error).toBe('syntax')
        expect(parseModelFilter('a'.repeat(257)).error).toBe('length')
        expect(parseModelFilter('a{700}').error).toBe('complexity')
    })

    it('preserves defaults and a selected model while hiding unrelated choices', () => {
        const options = [
            { value: null, label: 'Default' },
            { value: 'gemini-4-hydrogen-xhigh', label: 'Hydrogen' },
            { value: 'claude-sonnet-5-5', label: 'Sonnet' },
            { value: 'gpt-6.1-sol', label: 'Sol' },
        ]
        expect(filterModelOptions(options, parseModelFilter('^gemini-').matcher, 'claude-sonnet-5-5')).toEqual(options.slice(0, 3))
        expect(filterModelOptions(options, parseModelFilter('').matcher)).toBe(options)
    })
})
