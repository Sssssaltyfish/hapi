import { useSyncExternalStore } from 'react'
import type { ToolGroupingMode } from '@/chat/toolGroups'

export type TerminalToolDisplayMode = 'minimal' | 'compact' | 'detailed'
export type ToolDisplayPreferences = {
    terminalToolDisplayMode: TerminalToolDisplayMode
    toolGroupingMode: ToolGroupingMode
    groupReasoning: boolean
}

const STORAGE_KEY = 'hapi-tool-display-preferences'
const LEGACY_KEYS = ['hapi-terminal-tool-display-mode', 'hapi-tool-card-display-mode', 'hapi-tool-grouping-mode']
const listeners = new Set<() => void>()
const defaults: ToolDisplayPreferences = { terminalToolDisplayMode: 'compact', toolGroupingMode: 'grouped', groupReasoning: true }
let snapshot = defaults
let memoryOnly: ToolDisplayPreferences | null = null

function verbosity(value: unknown): TerminalToolDisplayMode | undefined {
    return value === 'minimal' || value === 'compact' || value === 'detailed' ? value : undefined
}
function grouping(value: unknown): ToolGroupingMode | undefined {
    return value === 'grouped' || value === 'classified' || value === 'legacy' ? value : undefined
}

export function getToolDisplayPreferences(): ToolDisplayPreferences {
    if (memoryOnly) return memoryOnly
    let next: ToolDisplayPreferences
    try {
        let saved: Partial<ToolDisplayPreferences> | null = null
        try { saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null') as Partial<ToolDisplayPreferences> | null } catch { /* Read legacy values if the new record is malformed. */ }
        const unified = localStorage.getItem('hapi-tool-card-display-mode')
        next = {
            terminalToolDisplayMode: verbosity(saved?.terminalToolDisplayMode)
                ?? verbosity(localStorage.getItem('hapi-terminal-tool-display-mode'))
                ?? verbosity(unified) ?? 'compact',
            toolGroupingMode: grouping(saved?.toolGroupingMode)
                ?? grouping(localStorage.getItem('hapi-tool-grouping-mode'))
                ?? (unified === 'compact' || unified === 'detailed' ? 'classified' : 'grouped'),
            groupReasoning: saved?.groupReasoning !== false,
        }
    } catch { next = snapshot }
    if (next.terminalToolDisplayMode !== snapshot.terminalToolDisplayMode
        || next.toolGroupingMode !== snapshot.toolGroupingMode
        || next.groupReasoning !== snapshot.groupReasoning) snapshot = next
    return snapshot
}

function updatePreference(patch: Partial<ToolDisplayPreferences>) {
    const next = { ...getToolDisplayPreferences(), ...patch }
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
        for (const key of LEGACY_KEYS) localStorage.removeItem(key)
    } catch { memoryOnly = next }
    snapshot = next
    for (const listener of listeners) listener()
}
function subscribe(listener: () => void) {
    listeners.add(listener)
    const storage = (event: StorageEvent) => {
        if (event.key === null || event.key === STORAGE_KEY || LEGACY_KEYS.includes(event.key)) {
            memoryOnly = null
            listener()
        }
    }
    window.addEventListener('storage', storage)
    return () => { listeners.delete(listener); window.removeEventListener('storage', storage) }
}

export function getTerminalToolDisplayModeOptions(): ReadonlyArray<{ value: TerminalToolDisplayMode; labelKey: string }> {
    return ['minimal', 'compact', 'detailed'].map(value => ({ value: value as TerminalToolDisplayMode, labelKey: `settings.chat.terminalToolDisplay.${value}` }))
}
export function getToolGroupingModeOptions(): ReadonlyArray<{ value: ToolGroupingMode; labelKey: string }> {
    return ['grouped', 'classified', 'legacy'].map(value => ({ value: value as ToolGroupingMode, labelKey: `settings.chat.toolGrouping.${value}` }))
}
const setTerminalToolDisplayMode = (terminalToolDisplayMode: TerminalToolDisplayMode) => updatePreference({ terminalToolDisplayMode })
const setToolGroupingMode = (toolGroupingMode: ToolGroupingMode) => updatePreference({ toolGroupingMode })
const setGroupReasoning = (groupReasoning: boolean) => updatePreference({ groupReasoning })

export function useToolDisplayPreferences() {
    return {
        ...useSyncExternalStore(subscribe, getToolDisplayPreferences, () => defaults),
        setTerminalToolDisplayMode,
        setToolGroupingMode,
        setGroupReasoning,
    }
}
