import { onlineManager } from '@tanstack/react-query'

export type PageLifecycleEvent = 'hidden' | 'visible' | 'online' | 'restore' | 'reachable'

// A private hub can remain reachable without Internet connectivity. An OS
// offline hint must never close a healthy stream or suspend its retry loop.
export function reportHubReachable(): void {
    if (onlineManager.isOnline()) return
    onlineManager.setOnline(true)
    window.dispatchEvent(new Event('hapi:reachable'))
}

export function canResumePage(): boolean {
    return document.visibilityState === 'visible'
}

/** The initial pageshow belongs to page load. Only a bfcache restore is a wakeup. */
export function subscribePageLifecycle(listener: (event: PageLifecycleEvent) => void): () => void {
    const visibility = () => listener(document.visibilityState === 'visible' ? 'visible' : 'hidden')
    const online = () => listener('online')
    const reachable = () => listener('reachable')
    const show = (event: PageTransitionEvent) => {
        if (event.persisted) listener('restore')
    }
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('online', online)
    window.addEventListener('hapi:reachable', reachable)
    window.addEventListener('pageshow', show)
    return () => {
        document.removeEventListener('visibilitychange', visibility)
        window.removeEventListener('online', online)
        window.removeEventListener('hapi:reachable', reachable)
        window.removeEventListener('pageshow', show)
    }
}
