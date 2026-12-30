import { useSyncExternalStore } from 'react'
import { onlineManager } from '@tanstack/react-query'

const subscribe = (notify: () => void) => onlineManager.subscribe(notify)
const getSnapshot = () => onlineManager.isOnline()

function getServerSnapshot(): boolean {
    return true
}

export function useOnlineStatus(): boolean {
    return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)
}
