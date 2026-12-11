import type { SyncEvent } from '@hapi/protocol'
import type { Store } from '../store'

/** A lost worker/Hub connection makes a dispatch unconfirmed, never replayable. */
export function recoverPendingSteering(store: Store, sessionId: string, emit: (event: SyncEvent) => void): void {
    const localIds = store.messages.markDispatchingMessagesIndeterminate(sessionId)
    if (localIds.length) emit({ type: 'messages-indeterminate', sessionId, localIds })
}
