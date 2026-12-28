import type { ApiClient } from '@/api/client'
import {
    buildNativeThreadHref, extractSessionCitationIds, NATIVE_THREAD_REFERENCES_HEADER,
    NATIVE_THREAD_REFERENCES_INSTRUCTIONS, SESSION_REFERENCE_STEER_SUFFIX,
    type NativeThreadReference,
} from '@hapi/protocol/sessionCitation'
import { serializeResponseAnnotations } from '@/lib/responseAnnotations'
import { splitTerminalExcerpts } from '@/lib/terminal-composer'
import { splitCodexInputContext } from '@hapi/protocol/codexInputContext'
import { parseCodexNativeSessionId } from './session-key'
import type { NativeEndpoint } from './types'

export function mappedNativeEndpoints(endpoints: readonly NativeEndpoint[]) {
    const hosts = new Map<string, number>()
    for (const { desktopHostId: host } of endpoints) {
        if (host) hosts.set(host, (hosts.get(host) ?? 0) + 1)
    }
    return new Map(endpoints.filter(endpoint => endpoint.desktopHostId
        && /^[a-zA-Z0-9._:-]+$/.test(endpoint.desktopHostId) && hosts.get(endpoint.desktopHostId) === 1)
        .map(endpoint => [endpoint.id, endpoint]))
}

/** Resolve routing locally. The daemon checks access when the agent reads the chat. */
export async function nativeThreadReferenceMessage(
    api: ApiClient,
    current: { endpointId: string; threadId: string },
    message: string,
    endpoints?: readonly NativeEndpoint[],
): Promise<string> {
    const parsed = splitCodexInputContext(message)
    const { body: request } = splitTerminalExcerpts(parsed.body)
    const targets = extractSessionCitationIds(request).flatMap(sessionId => {
        const native = parseCodexNativeSessionId(sessionId)
        return native && !(native.endpointId === current.endpointId && native.threadId === current.threadId)
            ? [{ sessionId, ...native }] : []
    })
    if (!targets.length) return message
    if (targets.length > 32) throw new Error('Select at most 32 referenced Codex chats per message')
    const mapped = mappedNativeEndpoints(endpoints ?? (await api.getCodexNativeEndpoints()).endpoints)
    const references: NativeThreadReference[] = [...parsed.references]
    const hrefs = new Map<string, string>()
    const seen = new Set(parsed.references.map(reference => JSON.stringify([reference.hostId, reference.threadId])))
    for (const { sessionId, endpointId, threadId } of targets) {
        const hostId = mapped.get(endpointId)?.desktopHostId
        if (!hostId) throw new Error('The selected Codex connection has no unique Desktop host mapping')
        if (!/^[a-zA-Z0-9_-]{1,500}$/.test(threadId)) throw new Error('Invalid Codex thread reference')
        hrefs.set(sessionId, buildNativeThreadHref(threadId, hostId))
        const key = JSON.stringify([hostId, threadId])
        if (!seen.has(key)) { seen.add(key); references.push({ hostId, threadId }) }
    }
    let body = request.replace(/(^|[\s("'=])((?:https?:\/\/[^/\s)\]"']+)?(?:\/[\w.-]+)*\/sessions\/([^/?#\s)\]"']+)(?:[?#][^\s)\]"']*)?)/g, (whole, prefix: string, _href: string, encoded: string) => {
        try {
            const href = hrefs.get(decodeURIComponent(encoded))
            return href ? prefix + href : whole
        } catch { return whole }
    })
    // Canonical plain-text copies carry the runner peer-tool instruction. Every
    // referenced target here is native, so its actual tool is read_thread.
    if (extractSessionCitationIds(request).every(id => hrefs.has(id))) body = body.split(SESSION_REFERENCE_STEER_SUFFIX).join('')
    const context = [NATIVE_THREAD_REFERENCES_HEADER, NATIVE_THREAD_REFERENCES_INSTRUCTIONS, JSON.stringify(references)].join('\n')
    const terminalPrefix = parsed.body.slice(0, parsed.body.length - request.length)
    return serializeResponseAnnotations(terminalPrefix + body + '\n', parsed.annotations, context)
}
