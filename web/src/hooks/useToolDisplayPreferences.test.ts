import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'
import { getToolDisplayPreferences, useToolDisplayPreferences } from './useToolDisplayPreferences'

describe('tool display preferences', () => {
    beforeEach(() => localStorage.clear())
    it.each([['grouped', 'compact', 'grouped'], ['compact', 'compact', 'classified'], ['detailed', 'detailed', 'classified']])(
        'migrates the upstream %s choice without changing its grouping', (saved, verbosity, grouping) => {
            localStorage.setItem('hapi-tool-card-display-mode', saved)
            expect(getToolDisplayPreferences()).toEqual({ terminalToolDisplayMode: verbosity, toolGroupingMode: grouping })
        })
    it.each(['minimal', 'compact', 'detailed'])('keeps an explicit local %s preference and independent grouping', mode => {
        localStorage.setItem('hapi-tool-card-display-mode', 'detailed')
        localStorage.setItem('hapi-terminal-tool-display-mode', mode)
        localStorage.setItem('hapi-tool-grouping-mode', 'legacy')
        expect(getToolDisplayPreferences()).toEqual({ terminalToolDisplayMode: mode, toolGroupingMode: 'legacy' })
    })
    it('publishes both independent controls to mounted consumers and writes one migrated record', () => {
        localStorage.setItem('hapi-tool-card-display-mode', 'detailed')
        const first = renderHook(useToolDisplayPreferences)
        const second = renderHook(useToolDisplayPreferences)
        act(() => first.result.current.setTerminalToolDisplayMode('minimal'))
        expect(second.result.current.terminalToolDisplayMode).toBe('minimal')
        expect(second.result.current.toolGroupingMode).toBe('classified')
        act(() => second.result.current.setToolGroupingMode('grouped'))
        expect(first.result.current.terminalToolDisplayMode).toBe('minimal')
        expect(first.result.current.toolGroupingMode).toBe('grouped')
        expect(JSON.parse(localStorage.getItem('hapi-tool-display-preferences')!)).toEqual({ terminalToolDisplayMode: 'minimal', toolGroupingMode: 'grouped' })
        expect(localStorage.getItem('hapi-tool-card-display-mode')).toBeNull()
        expect(localStorage.getItem('hapi-terminal-tool-display-mode')).toBeNull()
        expect(localStorage.getItem('hapi-tool-grouping-mode')).toBeNull()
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
        expect(getToolDisplayPreferences()).toEqual({ terminalToolDisplayMode: 'minimal', toolGroupingMode: 'classified' })
    })
})
