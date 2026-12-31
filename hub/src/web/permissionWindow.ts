import { AGENT_MESSAGE_PAYLOAD_TYPE, isObject } from '@hapi/protocol'
import type { AgentState, AgentStateCompletedRequest, DecryptedMessage, Session, SyncEvent } from '@hapi/protocol/types'

// ACP records an instantaneous approval alongside each tool call. Keep a short
// fallback for live calls whose arguments arrive late. Never window a question,
// user decision, or a tombstone still masking a pending request.
function isAutomatic(id: string, entry: AgentStateCompletedRequest): boolean {
    return entry.toolCallId === id && entry.status === 'approved' && entry.decision === 'approved'
        && entry.createdAt != null && entry.createdAt === entry.completedAt
        && entry.answers == null && entry.reason == null && entry.mode == null && entry.allowTools == null
}

// Older ACP calls can have an empty input until permission is requested.
// Restore only missing fields on the requested page, never replace a tool's
// own arguments with the (sometimes different) approval description.
export function withToolFallback(message: DecryptedMessage, state: AgentState | null): DecryptedMessage {
    const row = message.content
    if (!state?.completedRequests || !isObject(row) || row.role !== 'agent') return message
    const payload = row.content
    if (!isObject(payload) || payload.type !== AGENT_MESSAGE_PAYLOAD_TYPE) return message
    const data = payload.data
    if (!isObject(data) || data.type !== 'tool-call' || typeof data.callId !== 'string') return message
    const entry = state.completedRequests[data.callId]
    if (!entry || !isAutomatic(data.callId, entry)) return message
    const missingInput = data.input == null || (isObject(data.input) && !Object.keys(data.input).length)
    const missingName = typeof data.name !== 'string' || /^(?:tool|unknown|generic|other)?$/i.test(data.name.trim())
    if (!missingInput && !missingName) return message
    const call = { ...data, name: missingName ? entry.tool : data.name, input: missingInput ? entry.arguments : data.input }
    return { ...message, content: { ...row, content: { ...payload, data: call } } }
}

export function permissionWindow(state: AgentState | null): AgentState | null {
    const completed = state?.completedRequests
    if (!completed) return state
    const ids = Object.keys(completed)
    let remaining = 64 * 1024
    let recent = 24
    const keep: string[] = []
    for (let i = ids.length - 1; i >= 0; i--) {
        const id = ids[i]!
        const entry = completed[id]!
        if (!state.requests?.[id] && isAutomatic(id, entry)) {
            if (recent-- <= 0 || remaining <= 0) continue
            const bytes = Buffer.byteLength(JSON.stringify(entry)) + Buffer.byteLength(id) + 4
            if (bytes > remaining) continue
            remaining -= bytes
        }
        keep.push(id)
    }
    if (keep.length === ids.length) return state
    return { ...state, completedRequests: Object.fromEntries(keep.reverse().map(id => [id, completed[id]!])) }
}

// Project before serializing, replay accounting and per-connection backpressure.
// The runner's versioned state and internal listeners still see the full record.
export function windowPermissionEvent(event: SyncEvent): SyncEvent {
    if (event.type === 'session-added') {
        if (!isObject(event.data) || !isObject(event.data.agentState)) return event
        const session = event.data as Session
        return { ...event, data: { ...session, agentState: permissionWindow(session.agentState) } }
    }
    if (event.type !== 'session-updated' || !event.data?.agentState) return event
    const data = event.data
    if ('agentStateVersion' in data) {
        return { ...event, data: { ...data, agentState: permissionWindow(data.agentState) } }
    }
    const patch = data.agentState
    if (!patch?.value) return event
    return { ...event, data: { ...data, agentState: { ...patch, value: permissionWindow(patch.value) } } }
}
