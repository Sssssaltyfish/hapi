import { useSyncExternalStore } from 'react'

export type SessionListTitleLines = 'single' | 'double'
const STORAGE_KEY = 'hapi-session-list-title-lines'
const listeners = new Set<() => void>()

function readPreference(): SessionListTitleLines {
    try { return typeof localStorage !== 'undefined' && localStorage.getItem(STORAGE_KEY) === 'single' ? 'single' : 'double' }
    catch { return 'double' }
}

let titleLines = readPreference()

function onStorage(event: StorageEvent) {
    if (event.key !== STORAGE_KEY && event.key !== null) return
    titleLines = readPreference()
    for (const listener of listeners) listener()
}

function subscribe(listener: () => void) {
    if (listeners.size === 0) {
        titleLines = readPreference()
        window.addEventListener('storage', onStorage)
    }
    listeners.add(listener)
    return () => {
        listeners.delete(listener)
        if (listeners.size === 0) window.removeEventListener('storage', onStorage)
    }
}

function setTitleLines(value: SessionListTitleLines) {
    titleLines = value
    try {
        if (value === 'double') localStorage.removeItem(STORAGE_KEY)
        else localStorage.setItem(STORAGE_KEY, value)
    } catch { /* Keep the preference usable when storage is unavailable. */ }
    for (const listener of listeners) listener()
}

export function useSessionListTitleLines() {
    const sessionListTitleLines = useSyncExternalStore(subscribe, () => titleLines, () => 'double' as const)
    return { sessionListTitleLines, setSessionListTitleLines: setTitleLines }
}
