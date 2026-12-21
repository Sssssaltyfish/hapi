import type { NativeService } from './service'
import { record, text, type NativeRecord } from './transport'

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

/** The daemon owns queued input; a later start failure must not undo acceptance. */
export async function queueNativeInput(
    native: NativeService,
    threadId: string,
    input: NativeRecord[],
    clientId: string
): Promise<NativeRecord & { accepted: true }> {
    const creatingEmpty = native.isCreatingEmpty(threadId)
    const queued = record(await native.control(threadId, 'thread/queue/add', {
        input,
        clientUserMessageId: clientId
    }))
    const queuedId = record(queued.queuedSubmission).id
    if (typeof queuedId !== 'string' || !queuedId) {
        throw new Error('Native input acceptance could not be confirmed')
    }
    if (creatingEmpty) return { ...queued, accepted: true }
    return { ...queued, ...await scheduleQueuedInput(native, threadId) }
}

export async function scheduleQueuedInput(
    native: NativeService,
    threadId: string,
    cachedClientId?: string
): Promise<NativeRecord & { accepted: true }> {
    try {
        // queue/add persists input even for unloaded threads. Only a loaded
        // thread can drain it, and the browser's event stream may have gone away.
        const state = record(await native.control(threadId, 'thread/read', { includeTurns: false }))
        const runtime = record(record(state.thread).status).type
        if (runtime === 'active') return { accepted: true }
        if (cachedClientId) {
            let queued = false
            for await (const page of nativeQueuePages(native, threadId)) {
                queued = page.some(row => row.clientUserMessageId === cachedClientId)
                if (queued) break
            }
            if (!queued) return { accepted: true }
        }
        if (runtime === 'notLoaded') await native.resumeQueuedThread(threadId)
        const page = record(await native.control(threadId, 'thread/turns/list', {
            limit: 1,
            sortDirection: 'desc',
            itemsView: 'notLoaded'
        }))
        const latest = record(Array.isArray(page.data) ? page.data[0] : undefined)
        if (latest.status !== 'interrupted') return { accepted: true }
        const [metadata, pending] = await Promise.all([
            native.readThread(threadId).then(record),
            native.control(threadId, 'thread/queue/list', { limit: 1 }).then(record)
        ])
        if (record(record(metadata.thread).status).type === 'active'
            || (Array.isArray(pending.data) && pending.data.length === 0)) {
            return { accepted: true }
        }
        let started: unknown
        try {
            started = await native.control(threadId, 'thread/queue/start', {})
        } catch (error) {
            if (error instanceof Error && error.message === 'queue is empty') {
                return { accepted: true }
            }
            throw error
        }
        return { accepted: true, started }
    } catch (error) {
        return {
            accepted: true,
            startError: error instanceof Error ? error.message : String(error)
        }
    }
}
