import { useQuery } from '@tanstack/react-query'
import { useMemo } from 'react'
import { parseModelFilter } from '@hapi/protocol/modelFilters'
import type { ApiClient } from '@/api/client'
import { queryKeys } from '@/lib/query-keys'

export function useCompiledModelFilter(source?: string) {
    return useMemo(() => parseModelFilter(source).matcher, [source])
}

export function useSessionModelFilter(api: ApiClient, provider: string) {
    const query = useQuery({
        queryKey: queryKeys.hubSettings,
        queryFn: () => api.getHubSettings(),
        staleTime: 30_000,
        retry: false,
    })
    return useCompiledModelFilter(query.data?.modelFilterRegexes?.[provider])
}
