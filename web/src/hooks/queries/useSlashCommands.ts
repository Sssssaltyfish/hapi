import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useMemo } from 'react'
import type { ApiClient } from '@/api/client'
import type { SlashCommand } from '@/types/api'
import type { Suggestion } from '@/hooks/useActiveSuggestions'
import { queryKeys } from '@/lib/query-keys'
import { getBuiltinSlashCommands, mergeSlashCommands } from '@/lib/codexSlashCommands'
import { isAgyReportCommand } from '@hapi/protocol/slashCommands'

function levenshteinDistance(a: string, b: string): number {
    if (a.length === 0) return b.length
    if (b.length === 0) return a.length
    const matrix: number[][] = []
    for (let i = 0; i <= b.length; i++) matrix[i] = [i]
    for (let j = 0; j <= a.length; j++) matrix[0][j] = j
    for (let i = 1; i <= b.length; i++) {
        for (let j = 1; j <= a.length; j++) {
            matrix[i][j] = b[i - 1] === a[j - 1]
                ? matrix[i - 1][j - 1]
                : Math.min(matrix[i - 1][j - 1] + 1, matrix[i][j - 1] + 1, matrix[i - 1][j] + 1)
        }
    }
    return matrix[b.length][a.length]
}

export function useSlashCommands(
    api: ApiClient | null,
    sessionId: string | null,
    agentType: string = 'claude'
): {
    commands: SlashCommand[]
    isLoading: boolean
    error: string | null
    getSuggestions: (query: string) => Promise<Suggestion[]>
    refreshCommands: () => SlashCommand[] | null | Promise<SlashCommand[] | null>
} {
    const resolvedSessionId = sessionId ?? 'unknown'
    const client = useQueryClient()

    // Fetch user-defined commands from the CLI (requires active session)
    const commandQueryOptions = {
        queryKey: queryKeys.slashCommands(resolvedSessionId),
        queryFn: async () => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            return await api.getSlashCommands(sessionId)
        },
        // Same reasoning as useSkills: the command list is near-static, so it
        // is refetched when the user opens the menu with "/" rather than on a
        // 30s timer that runs for as long as the session is open.
        staleTime: 5 * 60_000,
        retry: false, // Don't retry RPC failures
    }
    const query = useQuery({
        ...commandQueryOptions,
        enabled: Boolean(api && sessionId),
        refetchOnWindowFocus: true,
        gcTime: 30 * 60 * 1000,
    })

    // Merge local built-ins with commands discovered by the active CLI.
    // The CLI can expose agent-specific built-ins plus user/plugin/project commands;
    // keep local built-ins as an offline fallback, then append/override from RPC.
    const commands = useMemo(() => {
        const builtin = getBuiltinSlashCommands(agentType)

        if (query.data?.success && query.data.commands) {
            return mergeSlashCommands([...builtin, ...query.data.commands])
        }

        // Fallback to built-in commands only
        return builtin
    }, [agentType, query.data])

    const getSuggestions = useCallback(async (queryText: string): Promise<Suggestion[]> => {
        // Opening the menu is the one moment a stale list is visible, so
        // refresh here instead of polling in the background. Fire-and-forget:
        // the /slash-commands RPC can stall for its full 30s timeout when the
        // CLI is wedged, and the menu must show cached + built-in commands
        // immediately - the refreshed list flows in via query state.
        if (queryText === '/' && api && sessionId) {
            void query.refetch({ cancelRefetch: false })
        }

        const searchTerm = queryText.startsWith('/')
            ? queryText.slice(1).toLowerCase()
            : queryText.toLowerCase()

        const suggestion = (cmd: SlashCommand): Suggestion => ({
            key: `/${cmd.name}`,
            text: `/${cmd.name}`,
            label: `/${cmd.name}`,
            description: cmd.description ?? (cmd.source === 'builtin' ? undefined : 'Custom command'),
            content: cmd.content,
            source: cmd.source,
            invokeOnSelect: cmd.source === 'builtin' && (
                (agentType === 'codex' && (cmd.name === 'plan' || cmd.name === 'goal'))
                || (agentType !== 'codex' && cmd.name === 'approve')
                || (agentType === 'agy' && (cmd.name === 'artifact' || cmd.name === 'diff' || isAgyReportCommand(cmd.name)))
            )
        })
        if (!searchTerm) return commands.map(suggestion)

        const maxDistance = Math.max(2, Math.floor(searchTerm.length / 2))
        return commands
            .map(cmd => {
                const name = cmd.name.toLowerCase()
                let score: number
                if (name === searchTerm) score = 0
                else if (name.startsWith(searchTerm)) score = 1
                else if (name.includes(searchTerm)) score = 2
                else {
                    const dist = levenshteinDistance(searchTerm, name)
                    score = dist <= maxDistance ? 3 + dist : Infinity
                }
                return { cmd, score }
            })
            .filter(item => item.score < Infinity)
            .sort((a, b) => a.score - b.score)
            .map(({ cmd }) => suggestion(cmd))
    }, [agentType, api, commands, query.refetch, sessionId])

    return {
        commands,
        refreshCommands: () => {
            const cached = client.getQueryState<{ success: boolean; commands?: SlashCommand[] }>(commandQueryOptions.queryKey)
            if (cached?.data?.success && cached.data.commands && !cached.isInvalidated
                && Date.now() - cached.dataUpdatedAt < commandQueryOptions.staleTime) {
                return mergeSlashCommands([...getBuiltinSlashCommands(agentType), ...cached.data.commands])
            }
            return (async () => { try {
                // Read freshness from the cache itself: observer notifications
                // can lag behind a synchronous catalog invalidation.
                const result = await client.fetchQuery(commandQueryOptions)
                if (!result.success || !result.commands) return null
                return mergeSlashCommands([...getBuiltinSlashCommands(agentType), ...result.commands])
            } catch { return null } })()
        },
        isLoading: query.isLoading,
        error: query.error instanceof Error ? query.error.message : query.error ? 'Failed to load commands' : null,
        getSuggestions,
    }
}
