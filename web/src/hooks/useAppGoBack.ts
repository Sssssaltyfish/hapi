import { useCallback } from 'react'
import { useLocation, useNavigate, useRouter } from '@tanstack/react-router'
import { PRESERVE_SESSION_SIDEBAR_SCROLL } from '@/lib/sessionNavigation'

export function getSettingsBackTarget(pathname: string): string | null {
    if (pathname === '/settings') return '/sessions'
    if (pathname === '/settings/voice/advanced' || pathname === '/settings/voice/voices') return '/settings/voice'
    if (pathname.startsWith('/settings/')) return '/settings'
    return null
}

export function getSessionFilesBackSearch(search: unknown): {
    tab?: 'changes' | 'directories' | 'artifacts'
    query?: string
    dir?: string
} {
    if (!search || typeof search !== 'object') return {}

    const currentSearch = search as { tab?: unknown; query?: unknown; dir?: unknown }
    return {
        ...(currentSearch.tab === 'changes' ? { tab: 'changes' as const } : {}),
        ...(typeof currentSearch.dir === 'string' && currentSearch.dir ? { dir: currentSearch.dir } : {}),
        ...(currentSearch.tab === 'directories' ? { tab: 'directories' as const } : {}),
        ...(currentSearch.tab === 'artifacts' ? { tab: 'artifacts' as const } : {}),
        ...(typeof currentSearch.query === 'string' && currentSearch.query.length > 0
            ? { query: currentSearch.query }
            : {}),
    }
}

export function useAppGoBack(): () => void {
    const navigate = useNavigate()
    const router = useRouter()
    const pathname = useLocation({ select: (location) => location.pathname })
    const search = useLocation({ select: (location) => location.search })

    return useCallback(() => {
        if (pathname === '/sessions/new') {
            navigate({
                to: '/sessions',
                ...PRESERVE_SESSION_SIDEBAR_SCROLL,
            })
            return
        }

        // Settings uses explicit parent routes so mobile drill-down remains predictable.
        const settingsBackTarget = getSettingsBackTarget(pathname)
        if (settingsBackTarget) {
            navigate({ to: settingsBackTarget })
            return
        }

        // An entry pushed by our browser can return to its exact parent (including
        // another preview). A pasted link or a new tab has no such history.
        const filesRoute = /^\/sessions\/([^/]+)\/files?$/.exec(pathname)
        if (filesRoute && router.state.location.state.sessionFileParent === decodeURIComponent(filesRoute[1])
            && router.history.canGoBack()) {
            router.history.back()
            return
        }
        if (pathname.match(/^\/sessions\/[^/]+\/file$/)) {
            const origin = search && typeof search === 'object' && 'origin' in search
                ? (search as { origin?: unknown }).origin
                : undefined
            if (origin === 'chat') {
                navigate({
                    to: pathname.replace(/\/file$/, ''),
                    ...PRESERVE_SESSION_SIDEBAR_SCROLL,
                })
                return
            }

            const filesPath = pathname.replace(/\/file$/, '/files')
            navigate({
                to: filesPath,
                search: getSessionFilesBackSearch(search),
                ...PRESERVE_SESSION_SIDEBAR_SCROLL,
            })
            return
        }

        // For session routes, navigate to parent path
        if (pathname.startsWith('/sessions/')) {
            const parentPath = pathname.replace(/\/[^/]+$/, '') || '/sessions'
            navigate({
                to: parentPath,
                ...PRESERVE_SESSION_SIDEBAR_SCROLL,
            })
            return
        }

        // Fallback to history.back() for other cases
        router.history.back()
    }, [navigate, pathname, router, search])
}
