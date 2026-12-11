import type { ReactNode } from 'react'
import { createContext, useContext, useMemo, useState } from 'react'
import { ChatCodeWrapScrollContext, type ChatCodeWrapScroll } from './code-wrap-scroll-context'
import type { ApiClient } from '@/api/client'
import type { TerminalToolDisplayMode } from '@/hooks/useToolDisplayPreferences'
import type { SessionMetadataSummary } from '@/types/api'

export type OlderHistoryLoadResult = 'loaded' | 'transient-stop' | 'terminal-stop'

export type HappyChatContextValue = {
    api: ApiClient
    sessionId: string
    metadata: SessionMetadataSummary | null
    liveRunnerReasoningId?: string | null
    terminalToolDisplayMode: TerminalToolDisplayMode
    /** Hub-wide AGENT_NOTIFY_SUMMARY chat display; polled once at chat shell. */
    showSessionSummaryInChat: boolean
    /** Effective hub input translation for this session; labels in-flight sends "Translating…". */
    inputTranslationEnabled?: boolean
    disabled: boolean
    allowInactiveFork?: boolean
    onRefresh: () => void
    codexPlanProposalId?: string | null
    onContinuePlan?: (planId: string) => void
    continuedPlanIds?: ReadonlySet<string>
    onRetryMessage?: (localId: string) => void
    historyActionPending?: boolean
    onBranchConversation?: (messageLocalId?: string, messageId?: string) => void
    onForkConversation?: (messageLocalId?: string) => Promise<void>
    onRewindConversation?: (messageLocalId: string) => Promise<void>
    isLatestCompletedBoundary?: (messageId: string) => boolean
    assistantForkPoints?: ReadonlyMap<string, string>
    onShareTurn?: (
        messageElement: HTMLElement | string | null,
        clientY?: number,
        fallbackSnapshot?: { html: string; text: string; role?: 'user' | 'assistant' }
    ) => void
    hasMoreMessages: boolean
    isSyncingTail: boolean
    isLoadingMoreMessages: boolean
    onNestedScrollFollowChange?: (followLatest: boolean) => void
    loadOlderMessagesPreservingScroll: () => Promise<OlderHistoryLoadResult>
}

const HappyChatContext = createContext<HappyChatContextValue | null>(null)

const MAX_CARD_EXPANSION_ENTRIES = 2048

function createToolGroupExpansionState() {
    let defaultOpen: boolean | undefined
    let revision = 0
    const entries = new Map<string, { open: boolean; revision: number }>()
    const resetForPreference = (nextDefault: boolean) => {
        if (defaultOpen === nextDefault) return
        defaultOpen = nextDefault
        entries.clear()
    }
    const remember = (toolIds: readonly string[], entry: { open: boolean; revision: number }) => {
        for (const id of toolIds) {
            entries.delete(id)
            entries.set(id, entry)
        }
        while (entries.size > MAX_CARD_EXPANSION_ENTRIES) {
            const oldest = entries.keys().next().value
            if (oldest === undefined) break
            entries.delete(oldest)
        }
    }
    return {
        get(toolIds: readonly string[], nextDefault: boolean): boolean {
            resetForPreference(nextDefault)
            let latest: { open: boolean; revision: number } | undefined
            for (const id of toolIds) {
                const entry = entries.get(id)
                if (entry && (!latest || entry.revision > latest.revision)) latest = entry
            }
            // Carry a manual choice across regrouping, even as old members leave the window.
            if (latest) remember(toolIds, latest)
            return latest?.open ?? nextDefault
        },
        set(toolIds: readonly string[], nextDefault: boolean, open: boolean) {
            resetForPreference(nextDefault)
            remember(toolIds, { open, revision: ++revision })
        }
    }
}

const ToolGroupExpansionContext = createContext<ReturnType<typeof createToolGroupExpansionState> | null>(null)

type NativeReasoningExpansion = { open: boolean; manual: boolean }

function createNativeReasoningExpansionState() {
    const entries = new Map<string, NativeReasoningExpansion>()
    return {
        get: (id: string) => entries.get(id),
        set(id: string, entry: NativeReasoningExpansion) {
            entries.delete(id)
            entries.set(id, entry)
            if (entries.size > MAX_CARD_EXPANSION_ENTRIES) {
                const oldest = entries.keys().next().value
                if (oldest !== undefined) entries.delete(oldest)
            }
        },
    }
}

const NativeReasoningExpansionContext = createContext<ReturnType<typeof createNativeReasoningExpansionState> | null>(null)

export function HappyChatProvider(props: {
    value: HappyChatContextValue
    codeWrapScroll?: ChatCodeWrapScroll
    children: ReactNode
}) {
    // Cards can remount when history changes the surrounding assistant response.
    const toolGroupExpansion = useMemo(createToolGroupExpansionState, [props.value.sessionId])
    const nativeReasoningExpansion = useMemo(createNativeReasoningExpansionState, [props.value.sessionId])
    // Keep dismissal outside virtualized cards so recycling cannot revive a menu.
    const [continued, setContinued] = useState<{ sessionId: string; ids: ReadonlySet<string> }>({
        sessionId: props.value.sessionId, ids: new Set()
    })
    const ids = continued.sessionId === props.value.sessionId ? continued.ids : new Set<string>()
    const value: HappyChatContextValue = {
        ...props.value,
        continuedPlanIds: ids,
        onContinuePlan: props.value.onContinuePlan ? (planId) => {
            if (props.value.disabled || props.value.codexPlanProposalId !== planId || ids.has(planId)) return
            setContinued({ sessionId: props.value.sessionId, ids: new Set([...ids, planId]) })
            props.value.onContinuePlan?.(planId)
        } : undefined
    }
    return (
        <HappyChatContext.Provider value={value}>
            <ChatCodeWrapScrollContext.Provider value={props.codeWrapScroll}>
                <ToolGroupExpansionContext.Provider value={toolGroupExpansion}>
                    <NativeReasoningExpansionContext.Provider value={nativeReasoningExpansion}>
                        {props.children}
                    </NativeReasoningExpansionContext.Provider>
                </ToolGroupExpansionContext.Provider>
            </ChatCodeWrapScrollContext.Provider>
        </HappyChatContext.Provider>
    )
}

export function useToolGroupExpansionState() {
    const state = useContext(ToolGroupExpansionContext)
    if (!state) throw new Error('HappyChatContext is missing')
    return state
}

export function useNativeReasoningExpansionState() {
    const state = useContext(NativeReasoningExpansionContext)
    if (!state) throw new Error('HappyChatContext is missing')
    return state
}

export function useOptionalHappyChatContext(): HappyChatContextValue | null {
    return useContext(HappyChatContext)
}

export function useHappyChatContext(): HappyChatContextValue {
    const ctx = useOptionalHappyChatContext()
    if (!ctx) {
        throw new Error('HappyChatContext is missing')
    }
    return ctx
}
