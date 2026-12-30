export type PageLifecycleEvent = 'hidden' | 'visible' | 'offline' | 'online' | 'restore'

export function canResumePage(): boolean {
    return document.visibilityState === 'visible' && navigator.onLine !== false
}

/** The initial pageshow belongs to page load. Only a bfcache restore is a wakeup. */
export function subscribePageLifecycle(listener: (event: PageLifecycleEvent) => void): () => void {
    const visibility = () => listener(document.visibilityState === 'visible' ? 'visible' : 'hidden')
    const online = () => listener('online')
    const offline = () => listener('offline')
    const show = (event: PageTransitionEvent) => {
        if (event.persisted) listener('restore')
    }
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('online', online)
    window.addEventListener('offline', offline)
    window.addEventListener('pageshow', show)
    return () => {
        document.removeEventListener('visibilitychange', visibility)
        window.removeEventListener('online', online)
        window.removeEventListener('offline', offline)
        window.removeEventListener('pageshow', show)
    }
}
