type SessionTitleSource = {
    id: string
    metadata?: {
        name?: string
        summary?: { text: string }
        promptTitle?: string
        path?: string
        flavor?: string | null
    } | null
}

export function isAgyPlaceholderTitle(title: unknown): boolean {
    return typeof title === 'string' && /^Conversation [0-9a-f]{8}$/i.test(title.trim())
}

function meaningfulSummary(session: SessionTitleSource): string | undefined {
    const summary = session.metadata?.summary?.text
    // AGY's ACP adapter emits this ID placeholder before a native title exists.
    return session.metadata?.flavor === 'agy' && isAgyPlaceholderTitle(summary) ? undefined : summary
}

/**
 * Distinguish explicit title metadata from path / ID display fallbacks.
 * Reference eligibility is based on conversation content, not this signal.
 */
export function hasSessionTitleSignal(session: SessionTitleSource): boolean {
    const meta = session.metadata
    if (!meta) return false
    if (meta.name?.trim()) return true
    if (meaningfulSummary(session)?.trim()) return true
    if (meta.promptTitle?.trim()) return true
    return false
}

export function getSessionTitle(session: SessionTitleSource): string {
    if (session.metadata?.name) {
        return session.metadata.name
    }
    const summary = meaningfulSummary(session)
    if (summary) {
        return summary
    }
    if (session.metadata?.promptTitle) {
        return session.metadata.promptTitle
    }
    if (session.metadata?.path) {
        const path = session.metadata.path
        const windowsPath = /^(?:[a-z]:[\\/]|\\)/i.test(path)
        const parts = windowsPath
            ? path.replace(/^[a-z]:/i, '').split(/[\\/]/).filter(Boolean)
            : path.split('/').filter(Boolean)
        return parts.length > 0 ? parts[parts.length - 1] : session.id.slice(0, 8)
    }
    return session.id.slice(0, 8)
}
