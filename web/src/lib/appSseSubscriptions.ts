export type AppGlobalSseSubscription = {
    all: true
    stateOnly: true
}

export type AppSessionSseSubscription = {
    sessionId: string
}

export function getAppGlobalSseSubscription(): AppGlobalSseSubscription {
    return { all: true, stateOnly: true }
}

export function getAppSessionSseSubscription(
    selectedSessionId: string | null | undefined
): AppSessionSseSubscription | null {
    if (!selectedSessionId) {
        return null
    }
    return { sessionId: selectedSessionId }
}
