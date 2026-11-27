import { supportsEffort } from '@hapi/protocol'

/** Labels shared by SessionHeader and composer StatusBar for supported reasoning providers. */

// Keep Codex permission status in English, matching the Desktop composer.
export const CODEX_APPROVAL_LABELS = {
    user: 'Ask for approval',
    auto_review: 'Approve for me',
    fullAccess: 'Full access',
    readOnly: 'Read only',
    custom: 'Custom',
} as const

export function getCodexApprovalStatusLabel(permissionMode?: string): string | null {
    switch (permissionMode) {
        case 'default': return CODEX_APPROVAL_LABELS.user
        case 'autoReview': return CODEX_APPROVAL_LABELS.auto_review
        case 'yolo': return CODEX_APPROVAL_LABELS.fullAccess
        case 'read-only': return CODEX_APPROVAL_LABELS.readOnly
        case 'safe-yolo': return CODEX_APPROVAL_LABELS.custom
        default: return null
    }
}

export function formatCompactReasoningLabel(effort?: string | null): string {
    const normalized = effort?.trim().toLowerCase()
    if (!normalized || normalized === 'default') return 'default'
    return normalized
}

export function formatReasoningLabel(effort?: string | null, showLabel = true): string {
    const value = formatCompactReasoningLabel(effort)
    return showLabel ? `effort ${value}` : value
}

/**
 * Status metadata comes from different session fields by agent protocol:
 * Codex/OpenCode publish model reasoning effort; the other effort-capable
 * flavors publish effort.
 */
export function getReasoningEffortForFlavor(
    agentFlavor: string | null | undefined,
    modelReasoningEffort?: string | null,
    effort?: string | null
): string | null {
    if (agentFlavor === 'codex' || agentFlavor === 'opencode') {
        return modelReasoningEffort?.trim() || null
    }
    if (supportsEffort(agentFlavor)) {
        return effort?.trim() || null
    }
    return null
}

export function shouldShowReasoningStatusLabel(
    agentFlavor: string | null | undefined,
    reasoningEffort?: string | null
): boolean {
    // Flavors whose models always take an effort show "default" when unset.
    if (agentFlavor === 'codex' || agentFlavor === 'opencode' || agentFlavor === 'claude' || agentFlavor === 'grok') return true
    // Pi and AGY models may have no effort at all; only show a real level.
    return supportsEffort(agentFlavor) && Boolean(reasoningEffort?.trim())
}
