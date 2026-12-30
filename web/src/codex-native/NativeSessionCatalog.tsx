import { subscribeNativeStream } from '@/api/nativeEventStream'
import { useEffect } from 'react'
import { type Query, useQuery, useQueryClient } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'
import type { SessionsResponse } from '@/types/api'
import type { NativeEvent } from './types'
import type { NativeVisibilityState } from '@hapi/protocol/codexNativeVisibility'
import { isNativeBackgroundThread } from '@hapi/protocol/codexNativeVisibility'
import { nativeCatalogKey } from './catalogQueries'
import { queryKeys } from '@/lib/query-keys'

/** Observe metadata changes; the home list itself contains every tracked row. */
export function NativeSessionCatalog({ api }: { api: ApiClient }) {
    const client = useQueryClient()
    const endpoints = useQuery({ queryKey: ['codex-native', 'endpoints'], queryFn: () => api.getCodexNativeEndpoints(), staleTime: 30_000, retry: false })
    const endpointIds = endpoints.data?.endpoints.map(endpoint => endpoint.id).join('\0') ?? ''
    useEffect(() => {
        const controller = new AbortController()
        // Ready and a retained reconciliation can arrive back-to-back from
        // several endpoints. Batch once per window without delaying later updates.
        let refreshTimer: ReturnType<typeof setTimeout> | undefined
        let refreshHome = false
        const pendingCatalog = new Map<string, Array<(query: Query) => boolean>>()
        const flushRefreshes = () => {
            refreshTimer = undefined
            if (refreshHome) void client.invalidateQueries({ queryKey: queryKeys.sessions })
            refreshHome = false
            for (const [endpointId, predicates] of pendingCatalog) {
                void client.invalidateQueries({
                    queryKey: nativeCatalogKey(api, endpointId),
                    predicate: query => predicates.some(matches => matches(query)),
                })
            }
            pendingCatalog.clear()
        }
        const refreshes = new Map<string, ReturnType<typeof setTimeout>>()
        const latestImportActivity = new Map<string, string>()
        const refreshImportOnActivity = (endpointId: string, threadId: string) => {
            const filters = { queryKey: nativeCatalogKey(api, endpointId, 'members'), type: 'active' as const }
            const cache = client.getQueryCache()
            const key = `${endpointId}:active-import`
            if (!cache.findAll(filters).length) return
            latestImportActivity.set(endpointId, threadId)
            if (refreshes.has(key)) return
            // A Desktop draft can emit thread/started before it has a durable directory entry.
            refreshes.set(key, setTimeout(async () => {
                await client.invalidateQueries(filters, { cancelRefetch: false })
                if (controller.signal.aborted) return
                const open = cache.findAll(filters)
                const found = open.some(query => {
                    const result = query.state.data as { pages: Array<{ data: Array<{ id: string }> }> } | undefined
                    return result?.pages.some(page => page.data.some(thread => thread.id === latestImportActivity.get(endpointId)))
                })
                if (open.length && !found) {
                    // The active notification can also precede the first input's index write.
                    refreshes.set(key, setTimeout(() => {
                        refreshes.delete(key)
                        if (!controller.signal.aborted) void client.invalidateQueries(filters)
                    }, 1000))
                } else refreshes.delete(key)
            }, 100))
        }
        const changed = (endpointId: string, event: NativeEvent) => {
            if (controller.signal.aborted) return
            const { method } = event, params = event.params ?? {}
            if (method === 'hapi/activity' && typeof params.threadId === 'string' && typeof params.at === 'number' && Number.isFinite(params.at)) {
                const at = params.at
                client.setQueryData<SessionsResponse>(queryKeys.sessions, previous => {
                    if (!previous) return previous
                    let changed = false
                    const sessions = previous.sessions.map(session => {
                        if (session.metadata?.nativeCodex?.endpointId !== endpointId
                            || session.metadata.nativeCodex.threadId !== params.threadId
                            || (session.lastActivityAt ?? 0) >= at) return session
                        changed = true
                        return { ...session, lastActivityAt: at }
                    })
                    return changed ? { ...previous, sessions } : previous
                })
                return
            }
            if (!['hapi/catalogReady', 'hapi/catalogReconciled', 'hapi/visibility/updated', 'project/changed', 'thread/project/updated', 'thread/started', 'thread/name/updated', 'thread/status/changed', 'thread/archived', 'thread/unarchived', 'thread/deleted'].includes(method)) return
            const thread = params.thread as Record<string, unknown> | undefined
            const threadId = typeof params.threadId === 'string' ? params.threadId : typeof thread?.id === 'string' ? thread.id : undefined
            const sessions = client.getQueryData<SessionsResponse>(queryKeys.sessions)?.sessions ?? []
            const known = threadId && sessions.some(session => session.metadata?.nativeCodex?.endpointId === endpointId && session.metadata.nativeCodex.threadId === threadId)
            if (!known && threadId && method === 'thread/status/changed' && (params.status as { type?: string } | undefined)?.type === 'active') {
                refreshImportOnActivity(endpointId, threadId)
            }
            const visibility = client.getQueryData<NativeVisibilityState>(nativeCatalogKey(api, endpointId, 'visibility'))
            const projectId = params.projectId ?? thread?.projectId
            const selectedProject = typeof projectId === 'string' && visibility?.projects.some(project => project.id === projectId)
            const home = ['hapi/catalogReady', 'hapi/catalogReconciled', 'hapi/visibility/updated', 'project/changed'].includes(method) || Boolean(known) || Boolean(selectedProject)
            const catalog = method !== 'thread/status/changed'
            if (!home && !catalog) return
            if (home) refreshHome = true
            if (catalog) {
                const predicates = pendingCatalog.get(endpointId) ?? []
                predicates.push(query => {
                    if (['hapi/catalogReady', 'hapi/catalogReconciled', 'hapi/visibility/updated', 'project/changed'].includes(method)) return true
                    if (query.queryKey[3] === 'visibility') return Boolean(known)
                    if (query.queryKey[3] === 'import-projects') return method === 'thread/started'
                    if (query.queryKey[3] !== 'members') return false
                    if (method === 'thread/project/updated' || method === 'thread/unarchived') return true
                    if (method === 'thread/started') {
                        if (thread && isNativeBackgroundThread(thread)) return query.queryKey[4] === 'background'
                        // A projectless start can acquire a Desktop group through its cwd/worktree.
                        return query.queryKey[4] === 'recent' || (!projectId && query.queryKey[4] !== 'background') || query.queryKey[4] === projectId
                    }
                    if (method === 'thread/name/updated' && query.queryKey[4] !== 'background') return true
                    const data = query.state.data as { pages?: Array<{ data?: Array<{ id?: string }> }> } | undefined
                    return Boolean(threadId && data?.pages?.some(page => page.data?.some(thread => thread.id === threadId)))
                })
                pendingCatalog.set(endpointId, predicates)
            }
            refreshTimer ??= setTimeout(flushRefreshes, 100)
        }
        const streams = typeof api.streamCodexNativeCatalog === 'function'
            ? endpointIds.split('\0').filter(Boolean).map(endpointId => subscribeNativeStream({
                ready: 'hapi/catalogReady',
                open: (signal, emit) => api.streamCodexNativeCatalog(endpointId, signal, emit),
                onEvent: event => changed(endpointId, event)
            }))
            : []
        return () => {
            controller.abort()
            clearTimeout(refreshTimer)
            for (const stop of streams) stop()
            for (const timer of refreshes.values()) clearTimeout(timer)
        }
    }, [api, endpointIds, client])
    return null
}
