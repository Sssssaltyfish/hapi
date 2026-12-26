import { useCallback, useMemo } from 'react'
import type { ApiClient } from '@/api/client'
import type { Suggestion, SuggestionRequestContext } from '@/hooks/useActiveSuggestions'
import type { SessionSummary } from '@/types/api'
import type { NativeEndpoint } from './types'
import { matchSessionsForMention } from '@/lib/sessionReference'
import { getSessionTitle } from '@/lib/sessionTitle'
import { serializeComposerSegments } from '@/lib/composerSegments'
import { createDeferredSuggestions } from '@/lib/deferredSuggestions'
import { mappedNativeEndpoints } from './nativeThreadReferences'

/** Reuse the existing suggestion UI and quoted path grammar. Superseded searches
 * cannot publish stale suggestions when a user types or changes conversations. */
export function useNativeSuggestions(api: ApiClient, threadId: string, context?: {
    endpointId: string
    sessions: readonly SessionSummary[]
    endpoints: readonly NativeEndpoint[]
    commands?: readonly { name: string; description: string }[]
}) {
    const deferred = useMemo(createDeferredSuggestions, [api, threadId, context?.endpointId])
    return useCallback(
        async (query: string, request: SuggestionRequestContext): Promise<Suggestion[]> => {
            if (query.startsWith('/')) return (context?.commands ?? []).filter(command => command.name.startsWith(query.slice(1).toLowerCase()))
                .map(command => ({ key: `/${command.name}`, text: `/${command.name}`, label: `/${command.name}`, description: command.description, source: 'builtin', invokeOnSelect: true }))
            if (!query.startsWith('@') && !query.startsWith('$')) return []
            const load = async () => (await api.getCodexNativeSuggestions(threadId, query, request.signal)).suggestions
            if (!query.startsWith('@')) return load()
            let threads: Suggestion[] = []
            if (context) {
                const mapped = mappedNativeEndpoints(context.endpoints)
                const candidates = context.sessions.filter(session => {
                    const native = session.metadata?.nativeCodex
                    return native && native.available !== false && mapped.has(native.endpointId)
                        && !(native.threadId === threadId && native.endpointId === context.endpointId)
                })
                threads = matchSessionsForMention(candidates, query.slice(1), { limit: 60 }).map(session => {
                    const title = getSessionTitle(session)
                    const endpoint = mapped.get(session.metadata!.nativeCodex!.endpointId)!
                    return {
                        key: `session:${session.id}`, group: 'threads', label: `@${title}`,
                        text: serializeComposerSegments([{ type: 'session', id: session.id, title }]),
                        description: endpoint.displayName || endpoint.label,
                        sessionMention: { id: session.id, title },
                    }
                })
            }
            return deferred(query, threads, load, request)
        },
        [api, threadId, deferred, context?.endpointId, context?.sessions, context?.endpoints, context?.commands]
    )
}
