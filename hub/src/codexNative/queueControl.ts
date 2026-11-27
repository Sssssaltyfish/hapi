import type { NativeService } from './service'
import { record, text, type NativeRecord } from './transport'

export async function activeNativeTurn(native: NativeService, threadId: string) {
    const metadata = record(await native.readThread(threadId))
    if (record(record(metadata.thread).status).type !== 'active') return null
    const page = record(await native.control(threadId, 'thread/turns/list', {
        limit: 1, sortDirection: 'desc', itemsView: 'notLoaded',
    }))
    const turn = record(Array.isArray(page.data) ? page.data[0] : undefined)
    return turn.status === 'inProgress' ? turn : null
}

export async function* nativeQueuePages(native: NativeService, threadId: string) {
    let cursor: string | undefined
    const seen = new Set<string>()
    do {
        const page = record(await native.control(threadId, 'thread/queue/list', { limit: 100, cursor }))
        if (!Array.isArray(page.data)) throw new Error('Invalid native queue response')
        yield page.data.map(record)
        cursor = text(page.nextCursor)
        if (cursor && seen.has(cursor)) throw new Error('Native queue pagination did not advance')
        if (cursor) seen.add(cursor)
    } while (cursor)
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
    const result = record(await native.control(threadId, 'turn/steer', {
        input: queued.input, clientUserMessageId: queued.clientUserMessageId, expectedTurnId,
    }))
    try {
        await native.control(threadId, 'thread/queue/delete', { queuedSubmissionId: queued.id })
        return { ...result, accepted: true }
    } catch (error) {
        // A cleanup failure follows accepted delivery. Resubmission could duplicate user input.
        return { ...result, accepted: true, cleanupError: error instanceof Error ? error.message : String(error) }
    }
}
