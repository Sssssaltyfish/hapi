import { getSessionTitle as getProtocolSessionTitle } from '@hapi/protocol/sessionTitle'
import { parseCodexNativeSessionId } from '@/codex-native/session-key'

export { hasSessionTitleSignal } from '@hapi/protocol/sessionTitle'

export function shortSessionId(id: string): string {
    return (parseCodexNativeSessionId(id)?.threadId ?? id).slice(0, 8)
}

export function getSessionTitle(session: Parameters<typeof getProtocolSessionTitle>[0]): string {
    const threadId = parseCodexNativeSessionId(session.id)?.threadId
    return getProtocolSessionTitle(threadId ? { ...session, id: threadId } : session)
}
