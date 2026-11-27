import type { Database } from 'bun:sqlite'
import { isObject, unwrapRoleWrappedRecordEnvelope } from '@hapi/protocol'
import { hasConversationMessageContent } from '@hapi/protocol/messages'
import { decodeMessageContent } from './contentCodec'
import { prepareCached } from './statementCache'

/** Content progress only: heartbeats, titles, settings and usage are not work. */
export function isSessionMessageActivity(content: unknown): boolean {
    const message = unwrapRoleWrappedRecordEnvelope(content)
    if (!message || (isObject(message.meta) && message.meta.isTranscriptEcho === true)) return false
    if (message.role === 'user') return hasConversationMessageContent(message)
    if (message.role !== 'agent' && message.role !== 'assistant') return false
    const value = message.content
    if (!isObject(value)) return typeof value === 'string' && value.trim().length > 0
    const data = isObject(value.data) ? value.data : null
    if (data?.isMeta === true) return false
    if (value.type === 'text') return typeof value.text === 'string' && value.text.trim().length > 0
    if (value.type === 'thinking') return typeof value.thinking === 'string' && value.thinking.trim().length > 0
    if (value.type === 'output' && data?.type === 'tool_progress') return true
    return hasConversationMessageContent({ ...message, role: 'agent' })
}

export function recordSessionMessageActivity(db: Database, sessionId: string, content: unknown, at: number): void {
    if (!Number.isFinite(at) || !isSessionMessageActivity(content)) return
    prepareCached(db, `UPDATE sessions SET last_activity_at = ?
        WHERE id = ? AND (last_activity_at IS NULL OR last_activity_at < ?)`)
        .run(at, sessionId, at)
}

/** One bounded upgrade pass; list requests never load/decompress history. */
export function backfillSessionActivity(db: Database): void {
    const sessions = db.prepare('SELECT id, last_user_message_at FROM sessions').all() as Array<{ id: string; last_user_message_at: number | null }>
    const tail = db.prepare('SELECT content, created_at FROM messages WHERE session_id = ? ORDER BY seq DESC LIMIT 200')
    const write = db.prepare('UPDATE sessions SET last_activity_at = ? WHERE id = ?')
    for (const session of sessions) {
        let latest = session.last_user_message_at
        for (const row of tail.iterate(session.id) as Iterable<{ content: string | Uint8Array; created_at: number }>) {
            if (latest !== null && row.created_at <= latest) continue
            if (isSessionMessageActivity(decodeMessageContent(row.content))) latest = row.created_at
        }
        if (latest !== null) write.run(latest, session.id)
    }
}
