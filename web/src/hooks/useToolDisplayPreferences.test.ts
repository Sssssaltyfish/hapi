import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'
import { getToolDisplayPreferences, useToolDisplayPreferences } from './useToolDisplayPreferences'

describe('tool display preferences', () => {
    beforeEach(() => localStorage.clear())
    it.each([['grouped', 'compact', 'grouped'], ['compact', 'compact', 'classified'], ['detailed', 'detailed', 'classified']])(
        'migrates the upstream %s choice without changing its grouping', (saved, verbosity, grouping) => {
            localStorage.setItem('hapi-tool-card-display-mode', saved)
            expect(getToolDisplayPreferences()).toEqual({ groupReasoning: true, terminalToolDisplayMode: verbosity, toolGroupingMode: grouping })
        })
    it('prefers the saved fork choices over the old upstream setting', () => {
        localStorage.setItem('hapi-tool-card-display-mode', 'detailed')
        localStorage.setItem('hapi-terminal-tool-display-mode', 'minimal')
        localStorage.setItem('hapi-tool-grouping-mode', 'legacy')
        expect(getToolDisplayPreferences()).toEqual({ groupReasoning: true, terminalToolDisplayMode: 'minimal', toolGroupingMode: 'legacy' })
    })
    it('keeps legacy cross-tab changes observable before a new record is saved', () => {
        const consumer = renderHook(useToolDisplayPreferences)
        act(() => {
            localStorage.setItem('hapi-tool-card-display-mode', 'detailed')
            window.dispatchEvent(new StorageEvent('storage', { key: 'hapi-tool-card-display-mode', newValue: 'detailed' }))
        })
        expect(consumer.result.current.terminalToolDisplayMode).toBe('detailed')
        expect(consumer.result.current.toolGroupingMode).toBe('classified')
    })
    it('recovers legacy choices when the canonical record is malformed', () => {
        localStorage.setItem('hapi-tool-display-preferences', '{')
        localStorage.setItem('hapi-terminal-tool-display-mode', 'minimal')
        localStorage.setItem('hapi-tool-grouping-mode', 'classified')
        expect(getToolDisplayPreferences()).toEqual({ groupReasoning: true, terminalToolDisplayMode: 'minimal', toolGroupingMode: 'classified' })
    })
})
