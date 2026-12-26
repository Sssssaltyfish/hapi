import { useCallback, useMemo } from 'react'
import type { QueryClient } from '@tanstack/react-query'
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
    queryClient: QueryClient
    cwd?: string
    endpointId: string
    sessions: readonly SessionSummary[]
    endpoints: readonly NativeEndpoint[]
    commands?: readonly { name: string; description: string }[]
}) {
    const deferred = useMemo(createDeferredSuggestions, [api, threadId, context?.endpointId, context?.cwd])
    return useCallback(
        async (query: string, request: SuggestionRequestContext): Promise<Suggestion[]> => {
            if (query.startsWith('/')) return (context?.commands ?? []).filter(command => command.name.startsWith(query.slice(1).toLowerCase()))
                .map(command => ({ key: `/${command.name}`, text: `/${command.name}`, label: `/${command.name}`, description: command.description, source: 'builtin', invokeOnSelect: true }))
            if (!query.startsWith('@') && !query.startsWith('$')) return []
            if (!query.startsWith('@')) return (await api.getCodexNativeSuggestions(threadId, query, request.signal, 'catalog')).suggestions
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
            // A catalog belongs to the chat, not to a keystroke. Keep discovery
            // alive across edits, but only publish to the current query.
            const key = ['native-mentions', api.getConversationCacheScope().key, context?.endpointId, threadId, context?.cwd]
            const search = query.slice(1).toLowerCase()
            const matches = (items: Suggestion[]) => items.filter(item => item.label.slice(1).toLowerCase().includes(search))
            const cached = context?.queryClient.getQueryData<Suggestion[]>(key)
            let catalog = matches(cached ?? [])
            const combined = () => [...threads, ...catalog, ...files]
            let files = deferred(query, [], async () => {
                const response = await api.getCodexNativeSuggestions(threadId, query, request.signal, 'files')
                return response.suggestions.filter(item => item.group === 'files' || item.group === 'folders')
            }, { signal: request.signal, publish: rows => {
                files = rows
                request.publish(combined())
            } })
            void context?.queryClient.fetchQuery({
                queryKey: key,
                queryFn: async ({ signal }) => {
                    const response = await api.getCodexNativeSuggestions(threadId, '@', signal, 'catalog')
                    return response.suggestions.filter(item => item.group === 'skills' || item.group === 'plugins' || item.group === 'apps')
                },
                staleTime: 60_000, retry: false,
            }).then(items => {
                if (items === cached || request.signal.aborted) return
                catalog = matches(items)
                request.publish(combined())
            }, () => { /* Files and the last known catalog remain usable. */ })
            return combined()
        },
        [api, threadId, deferred, context?.queryClient, context?.cwd, context?.endpointId, context?.sessions, context?.endpoints, context?.commands]
    )
}
