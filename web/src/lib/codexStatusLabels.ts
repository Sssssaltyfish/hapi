import { showsDefaultEffortLabel, supportsEffort, usesSessionModelReasoningEffort } from '@hapi/protocol'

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

export function getReasoningEffortForFlavor(
    agentFlavor: string | null | undefined,
    modelReasoningEffort?: string | null,
    effort?: string | null
): string | null {
    if (usesSessionModelReasoningEffort(agentFlavor)) {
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
    if (showsDefaultEffortLabel(agentFlavor)) return true
    return supportsEffort(agentFlavor) && Boolean(reasoningEffort?.trim())
}
