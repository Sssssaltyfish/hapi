// A dismissal is a local UI preference. Never store the question text or send a reply.
export function createQuestionDismissals(
    scope: { key: string; persistent: boolean } | undefined,
    endpoint: string | undefined,
    thread: string
) {
    const key = scope?.persistent
        ? 'hapi.native.dismissedQuestions:' + JSON.stringify([scope.key, endpoint, thread])
        : null
    let ids = new Set<string>()
    function read() {
        if (key) {
            try {
                const stored: unknown = JSON.parse(localStorage.getItem(key) ?? '[]')
                if (Array.isArray(stored)) {
                    ids = new Set([...ids, ...stored.filter(id => typeof id === 'string')])
                }
            } catch { /* Storage may be unavailable. Keep the in-memory set. */ }
        }
        return ids
    }
    function add(id: string) {
        ids = new Set([...read(), id].slice(-300))
        if (key) {
            try {
                localStorage.setItem(key, JSON.stringify([...ids]))
            } catch { /* Dismissal still applies to the current view. */ }
        }
        return ids
    }
    return { read, add }
}
