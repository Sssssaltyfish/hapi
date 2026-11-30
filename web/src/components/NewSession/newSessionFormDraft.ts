import {
    CREATABLE_AGENT_FLAVORS,
    Flavors,
    getYoloToggleMigrationMode,
    getPermissionModesForFlavor,
    normalizeCopilotAgentMode,
    type CodexCollaborationMode,
    type CopilotAgentMode,
    type PermissionModeOf,
    type PermissionMode
} from '@hapi/protocol'
import type { AgentType, LaunchEffort, CodexReasoningEffort, NewSessionServiceTier, SessionType } from './types'
import { resolvePermissionModeForFlavor } from '@hapi/protocol/peerSpawnDefaults'

const DRAFT_STORAGE_KEY = 'hapi:new-session-form-draft'

export type NativeWorkspaceCreationDraft = { signature: string; idempotencyKey: string; projectId?: string }

export type NewSessionFormDraft = {
    browseDraftId?: string
    agent: AgentType
    model: string
    cursorSelectedBase: string
    machineId: string | null
    effort: LaunchEffort
    modelReasoningEffort: CodexReasoningEffort
    serviceTier?: NewSessionServiceTier
    collaborationMode: CodexCollaborationMode
    copilotAgentMode: CopilotAgentMode
    yoloMode: boolean
    nativePermissionMode: PermissionMode
    grokPermissionMode: PermissionModeOf<typeof Flavors.grok>
    sessionType: SessionType
    worktreeName: string
    native?: {
        endpointId: string
        workspaceMode: 'none' | 'existing' | 'new'
        workspaceName: string
        projectId: string
        creation?: NativeWorkspaceCreationDraft
    }
}

export function saveNewSessionFormDraft(draft: NewSessionFormDraft): void {
    try {
        sessionStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(draft))
    } catch {
        // sessionStorage may be unavailable (private mode, quota)
    }
}

export function loadNewSessionFormDraft(): NewSessionFormDraft | null {
    try {
        const raw = sessionStorage.getItem(DRAFT_STORAGE_KEY)
        if (!raw) {
            return null
        }
        const parsed = JSON.parse(raw) as Partial<NewSessionFormDraft>
        if (typeof parsed.agent !== 'string' || typeof parsed.model !== 'string') {
            return null
        }
        // Coerce a stale/uncreatable agent (e.g. a pre-removal 'gemini' draft)
        // back to a launchable default. When the agent is coerced, also drop the
        // agent-dependent fields (model / cursor base / effort) so a Gemini
        // draft does not carry a Gemini model into the Claude fallback.
        const restoredAgent: AgentType = (CREATABLE_AGENT_FLAVORS as readonly string[]).includes(parsed.agent)
            ? (parsed.agent as AgentType)
            : 'claude'
        const agentPreserved = restoredAgent === parsed.agent
        const native = agentPreserved && restoredAgent === 'codex' && parsed.native
            && typeof parsed.native.endpointId === 'string' && parsed.native.endpointId
            && ['none', 'existing', 'new'].includes(parsed.native.workspaceMode)
            ? {
                endpointId: parsed.native.endpointId,
                workspaceMode: parsed.native.workspaceMode,
                workspaceName: typeof parsed.native.workspaceName === 'string' ? parsed.native.workspaceName : '',
                projectId: typeof parsed.native.projectId === 'string' ? parsed.native.projectId : '',
                ...(parsed.native.creation
                    && typeof parsed.native.creation.signature === 'string'
                    && typeof parsed.native.creation.idempotencyKey === 'string'
                    ? { creation: {
                        signature: parsed.native.creation.signature,
                        idempotencyKey: parsed.native.creation.idempotencyKey,
                        ...(typeof parsed.native.creation.projectId === 'string' ? { projectId: parsed.native.creation.projectId } : {}),
                    } } : {}),
            } : undefined
        return {
            ...(typeof parsed.browseDraftId === 'string' && parsed.browseDraftId ? { browseDraftId: parsed.browseDraftId } : {}),
            agent: restoredAgent,
            model: agentPreserved ? parsed.model : 'auto',
            cursorSelectedBase: agentPreserved && typeof parsed.cursorSelectedBase === 'string'
                ? parsed.cursorSelectedBase
                : 'auto',
            machineId: typeof parsed.machineId === 'string' ? parsed.machineId : null,
            effort: agentPreserved ? ((parsed.effort as LaunchEffort | undefined) ?? 'auto') : 'auto',
            modelReasoningEffort: agentPreserved
                ? ((parsed.modelReasoningEffort as CodexReasoningEffort | undefined) ?? 'default')
                : 'default',
            serviceTier: native && parsed.serviceTier === undefined ? undefined
                : agentPreserved && parsed.serviceTier === 'fast' ? 'fast' : 'standard',
            collaborationMode: agentPreserved && parsed.collaborationMode === 'plan' ? 'plan' : 'default',
            copilotAgentMode: agentPreserved
                ? normalizeCopilotAgentMode(parsed.copilotAgentMode)
                : 'interactive',
            yoloMode: Boolean(parsed.yoloMode),
            nativePermissionMode: (() => {
                const modes = getPermissionModesForFlavor(restoredAgent)
                const parsedMode = parsed.nativePermissionMode as PermissionMode | undefined
                if (agentPreserved && parsedMode && modes.includes(parsedMode)) {
                    return parsedMode
                }
                const yoloMigrationMode = getYoloToggleMigrationMode(restoredAgent)
                const legacyToggle = parsedMode === undefined || (restoredAgent === 'agy' && parsedMode === 'default')
                if (agentPreserved && legacyToggle && parsed.yoloMode && yoloMigrationMode && modes.includes(yoloMigrationMode)) {
                    return yoloMigrationMode
                }
                return resolvePermissionModeForFlavor('default', restoredAgent)
            })(),
            grokPermissionMode: agentPreserved
                && typeof parsed.grokPermissionMode === 'string'
                && Flavors.grok.allowsPermissionMode(parsed.grokPermissionMode)
                ? parsed.grokPermissionMode
                : 'default',
            sessionType: (parsed.sessionType as SessionType | undefined) ?? 'simple',
            worktreeName: typeof parsed.worktreeName === 'string' ? parsed.worktreeName : '',
            ...(native ? { native } : {}),
        }
    } catch {
        return null
    }
}

export function clearNewSessionFormDraft(): void {
    try {
        sessionStorage.removeItem(DRAFT_STORAGE_KEY)
    } catch {
        // ignore
    }
}

/** Restore draft after Browse → /sessions/new?directory=… remount. */
export function shouldRestoreNewSessionFormDraft(args: {
    initialDirectory?: string
    initialMachineId?: string
    browseDraftId?: string
}): boolean {
    return Boolean(args.browseDraftId || args.initialDirectory?.trim())
}

export function newSessionDraftMatchesMachine(
    draft: NewSessionFormDraft,
    machineId: string | null | undefined,
    nativeEndpointId?: string
): boolean {
    if (draft.native) return draft.native.endpointId === nativeEndpointId
    if (nativeEndpointId) return false
    if (!draft.machineId || !machineId) {
        return true
    }
    return draft.machineId === machineId
}
