import { mergeReadState } from '@hapi/protocol'
import { type QueryClient, useQuery, useQueryClient } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'
import type { Session } from '@/types/api'
import { reconcileSessionDetail } from '@/lib/sessionPatch'
import { readSessionWithLiveUpdates } from '@/lib/sessionDetailRead'
import { queryKeys } from '@/lib/query-keys'

export function isSessionNotFoundError(error: unknown): boolean {
    return error instanceof Error
        && (error.message.includes('HTTP 404') || error.message.includes('Session not found'))
}

// Session detail freshness is driven by SSE events (`useSSE` patches the cache
// directly on `session-updated`).  The REST endpoint is only a cold-start /
// reconnect-recovery path, so a long per-query staleTime extends the global
// default (5s, see `web/src/lib/query-client.ts`) for `useSession` only — this
// suppresses remount-refetch when the user navigates back to a recently-viewed
// session within the window, without making the UI stale.  Explicit
// `invalidateQueries` calls (SSE fallback path, reconnect-recovery in
// `App.tsx`) still refetch active observers regardless of staleTime, so live
// updates and recovery flows continue to work.  See tiann/hapi#884.
export const SESSION_DETAIL_STALE_TIME_MS = 30_000

// One budget per attempt, including a 401 refresh or an SSE conflict recheck.
// A refresh may be shared by other requests and cannot itself be cancelled.
async function readDetail(client: QueryClient, api: ApiClient, id: string, signal: AbortSignal) {
    const deadline = new AbortController()
    const combined = AbortSignal.any([signal, deadline.signal])
    const timer = setTimeout(() => deadline.abort(new Error('Session request timed out')), 15_000)
    const cancelled = new Promise<never>((_, reject) => {
        combined.addEventListener('abort', () => reject(combined.reason), { once: true })
    })
    try {
        return await readSessionWithLiveUpdates(client, id, () => {
            combined.throwIfAborted()
            return Promise.race([api.getSession(id, combined), cancelled])
        })
    } finally {
        clearTimeout(timer)
    }
}

export function useSession(api: ApiClient | null, sessionId: string | null): {
    session: Session | null
    isLoading: boolean
    isFetching: boolean
    error: string | null
    notFound: boolean
    refetch: () => Promise<unknown>
} {
    const queryClient = useQueryClient()
    const resolvedSessionId = sessionId ?? 'unknown'
    const query = useQuery({
        queryKey: queryKeys.session(resolvedSessionId),
        networkMode: 'always', // A private Hub may be reachable while the browser reports offline.
        queryFn: async ({ signal }) => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            const response = await readDetail(queryClient, api, sessionId, signal)
            const current = queryClient.getQueryData<{ session: Session }>(queryKeys.session(sessionId))?.session
            return { ...response, session: { ...reconcileSessionDetail(current, response.session),
                ...(current && current.metadataVersion > response.session.metadataVersion
                    ? { metadata: current.metadata, metadataVersion: current.metadataVersion } : {}),
                contentRevision: Math.max(current?.contentRevision ?? 0, response.session.contentRevision ?? 0),
                readState: mergeReadState(current?.readState, response.session.readState)
            } }
        },
        enabled: Boolean(api && sessionId),
        staleTime: SESSION_DETAIL_STALE_TIME_MS,
        // A cached disconnect can outlive a short reconnect. Verify it on entry,
        // without refetching every active session or archived transcript.
        refetchOnMount: query => query.state.data?.session.active === false
            && query.state.data.session.metadata?.lifecycleState !== 'archived' ? 'always' : true,
        retry: (failureCount, error) => {
            if (isSessionNotFoundError(error)) {
                return false
            }
            return failureCount < 1
        },
    })

    return {
        session: query.data?.session ?? null,
        isLoading: query.isLoading,
        isFetching: query.isFetching,
        error: query.error instanceof Error ? query.error.message : query.error ? 'Failed to load session' : null,
        notFound: isSessionNotFoundError(query.error) && !query.isFetching,
        refetch: query.refetch,
    }
}
