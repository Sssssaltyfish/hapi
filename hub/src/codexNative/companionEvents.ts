import type { SyncEvent } from '@hapi/protocol'
import type { NativeService } from './service'

/** A scoped daemon connection has no replay log. Reconnect always reconciles via REST. */
export async function subscribeCompanionEvents(
    service: NativeService, threadId: string, sessionId: string,
    send: (event: SyncEvent) => Promise<void>, disconnect: () => void,
) {
    let historyChanged = false, sessionChanged = false, closed = false, writing = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const schedule = () => {
        if (closed || writing || timer) return
        timer = setTimeout(() => {
            timer = undefined
            void flush().catch(disconnect)
        }, 100)
    }
    const flush = async () => {
        writing = true
        const history = historyChanged, session = sessionChanged
        historyChanged = false
        sessionChanged = false
        try {
            if (history && !closed) await send({ type: 'messages-invalidated', sessionId })
            if (session && !closed) await send({ type: 'session-updated', sessionId })
        } finally {
            writing = false
            if (historyChanged || sessionChanged) schedule()
        }
    }
    const release = await service.subscribe(threadId, event => {
        if (event.method === 'hapi/disconnected') { disconnect(); return }
        if (event.method === 'hapi/ready' || event.method === 'thread/rolledBack' ||
            event.method === 'thread/queue/changed' || event.method === 'item/completed' ||
            event.method === 'turn/completed' || event.method === 'turn/started') historyChanged = true
        if (event.method === 'hapi/ready' || event.method === 'hapi/request' || event.method === 'hapi/requestResolved' ||
            event.method.startsWith('thread/') || event.method.startsWith('turn/')) sessionChanged = true
        if (historyChanged || sessionChanged) schedule()
    })
    return () => { closed = true; clearTimeout(timer); release() }
}
