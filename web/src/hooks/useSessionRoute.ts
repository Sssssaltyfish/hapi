import { useMatches } from '@tanstack/react-router'

// Use the active route, since URLs may encode native IDs or include a trailing slash.
export function useSessionRoute() {
    return useMatches({
        select: matches => {
            const route = matches.at(-1)
            switch (route?.routeId) {
                case '/sessions/$sessionId':
                    return { sessionId: route.params.sessionId, page: 'chat' } as const
                case '/sessions/$sessionId/files':
                case '/sessions/$sessionId/file':
                    return { sessionId: route.params.sessionId, page: 'files' } as const
                case '/sessions/$sessionId/terminal':
                    return { sessionId: route.params.sessionId, page: 'terminal' } as const
                default:
                    return null
            }
        },
        structuralSharing: true,
    })
}
