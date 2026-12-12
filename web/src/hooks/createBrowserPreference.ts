import { useSyncExternalStore } from 'react'

// One storage listener per preference, even when every message subscribes.
export function createBrowserPreference<T extends string>(key: string, fallback: T, parse: (raw: string | null) => T) {
    const read = () => {
        try { return parse(localStorage.getItem(key)) } catch { return fallback }
    }
    let current = read()
    let inMemory = false
    const listeners = new Set<() => void>()
    const update = (value: T) => {
        if (current === value) return
        current = value
        listeners.forEach(notify => notify())
    }
    const onStorage = (event: StorageEvent) => {
        if (event.key !== key && event.key !== null) return
        inMemory = false
        update(read())
    }
    const subscribe = (notify: () => void) => {
        if (!listeners.size) window.addEventListener('storage', onStorage)
        listeners.add(notify)
        if (!inMemory) update(read())
        return () => {
            listeners.delete(notify)
            if (!listeners.size) window.removeEventListener('storage', onStorage)
        }
    }
    const set = (value: T) => {
        try {
            if (value === fallback) localStorage.removeItem(key)
            else localStorage.setItem(key, value)
            inMemory = false
        } catch {
            inMemory = true
        }
        update(value)
    }
    function useValue() {
        return useSyncExternalStore(subscribe, () => current, () => fallback)
    }
    return { read, set, useValue }
}
