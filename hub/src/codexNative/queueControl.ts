import type { NativeService } from './service'
import { record, text, type NativeRecord } from './transport'
import { submitNativeMessage } from './submission'
import { nativeQueuePages } from './queueInput'
export { nativeQueuePages } from './queueInput'

export async function activeNativeTurn(native: NativeService, threadId: string) {
    const metadata = record(await native.readThread(threadId))
    if (record(record(metadata.thread).status).type !== 'active') return null
    const page = record(await native.control(threadId, 'thread/turns/list', {
        limit: 1, sortDirection: 'desc', itemsView: 'notLoaded',
    }))
    const turn = record(Array.isArray(page.data) ? page.data[0] : undefined)
    return turn.status === 'inProgress' ? turn : null
}

export async function findQueued(native: NativeService, threadId: string, id: string) {
    for await (const page of nativeQueuePages(native, threadId)) {
        const item = page.find(item => item.id === id)
        if (item) return item
    }
    return undefined
}

export async function steerNativeQueued(native: NativeService, threadId: string, queued: NativeRecord, expectedTurnId: string) {
    if (!Array.isArray(queued.input) || !text(queued.clientUserMessageId)) return undefined
    const result = await submitNativeMessage(native, threadId, queued.input, String(queued.clientUserMessageId), expectedTurnId, 'promote')
    try {
        await native.control(threadId, 'thread/queue/delete', { queuedSubmissionId: queued.id })
        return { ...result, accepted: true }
    } catch (error) {
        // A cleanup failure follows accepted delivery. Resubmission could duplicate user input.
        return { ...result, accepted: true, cleanupError: error instanceof Error ? error.message : String(error) }
    }
}
