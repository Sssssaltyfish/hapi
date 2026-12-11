const listeners = new Set<() => void>()
const dispatch = () => { for (const listener of listeners) listener() }

/** One document listener for the transcript toolbar and standalone readers. */
export function subscribeSelectionChange(listener: () => void): () => void {
    if (listeners.size === 0) document.addEventListener('selectionchange', dispatch)
    listeners.add(listener)
    return () => {
        listeners.delete(listener)
        if (listeners.size === 0) document.removeEventListener('selectionchange', dispatch)
    }
}
