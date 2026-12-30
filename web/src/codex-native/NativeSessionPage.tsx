import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { SessionChat } from '@/components/SessionChat'
import { randomId } from '@/lib/randomId'
import { ApiError, type ApiClient } from '@/api/client'
import type { Session } from '@/types/api'
import type { ComposerSendError } from '@/components/AssistantChat/HappyComposer'
import { normalizeDecryptedMessage } from '@/chat/normalize'
import { reduceChatBlocks } from '@/chat/reducer'
import type { NormalizedMessage } from '@/chat/types'
import { nativeAsyncReplyTurn, nativeState, record } from './presentation'
import { createNativeItemProjector, projectNativeItems } from './projectNativeItems'
import { nativeReasoningMessageId, nativeReasoningParts } from './nativeReasoning'
import { useNativeThread } from './useNativeThread'
import { createNativeSessionApiAdapter } from './nativeSessionApiAdapter'
import { createQuestionDismissals } from './questionDismissals'
import { useNativeSuggestions } from './useNativeSuggestions'
import { getConversationReadingPosition } from '@/lib/conversation-reading-position'
import { getTimelineBlockSourceIds } from '@/lib/assistant-runtime'
import { getNativeApprovalStatusLabel, NativeApprovalSettings } from './NativeApprovalSettings'
import { useNativeQueue } from './useNativeQueue'
import { useNativeSendPreview } from './useNativeSendPreview'
import { optimisticUserMessage } from '@/lib/optimisticUserMessage'
import { NativeQueuedMessagesBar } from './NativeQueuedMessagesBar'
import type { NativeItemEntry } from './types'
import type { TimelineHistoryLocator } from '@/lib/stable-chat-timeline'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { queryKeys } from '@/lib/query-keys'
import { useSessions } from '@/hooks/queries/useSessions'
import { nativeThreadReferenceMessage } from './nativeThreadReferences'
import { NativeCommandInactiveError, NativeRecapCanceledError, useNativeThreadCommands } from './useNativeThreadCommands'
import { NativePlanButton, NativeThreadCommandsBar } from './NativeThreadCommandsBar'
import { isNativeCommandSubmissionUnconfirmed } from './nativeThreadCommands'
import { parseCodexThreadCommand, MAX_CODEX_GOAL_OBJECTIVE_CHARS } from '@hapi/protocol/codexThreadCommands'
import { serializeComposerDraft, splitComposerDraft } from '@/lib/terminal-composer'
import { useTranslation } from '@/lib/use-translation'
import { NativeManagementResult } from './NativeManagementResult'

function containsOutlineTarget(entries: NativeItemEntry[], targetMessageId: string): boolean {
    const messages = projectNativeItems(entries, [], false).messages
    const normalized = messages.map(normalizeDecryptedMessage).filter((message): message is NormalizedMessage => message !== null)
    return reduceChatBlocks(normalized, null).blocks.some(block => getTimelineBlockSourceIds(block).includes(targetMessageId))
}

export function NativeSessionPage({
    api,
    session,
    onBack,
    outline,
}: {
    api: ApiClient
    session: Session
    onBack: () => void
    outline?: boolean
}) {
    const native = session.metadata!.nativeCodex!
    const endpointApi = useMemo(
        () => api.withCodexNativeEndpoint(native.endpointId),
        [api, native.endpointId]
    )
    return (
        <NativeSessionChat
            key={JSON.stringify([api.getConversationCacheScope?.().key, session.namespace, native.endpointId, native.threadId, session.id])}
            api={endpointApi}
            session={session}
            onBack={onBack}
            outline={outline}
        />
    )
}

function NativeSessionChat({
    api,
    session,
    onBack,
    outline,
}: {
    api: ApiClient
    session: Session
    onBack: () => void
    outline?: boolean
}) {
    const native = session.metadata!.nativeCodex!
    const { sessions: mentionSessions } = useSessions(api)
    const catalogRow = useMemo(() => mentionSessions.find(row =>
        row.active && row.metadata?.nativeCodex?.endpointId === native.endpointId &&
        row.metadata.nativeCodex.threadId === native.threadId
    ), [mentionSessions, native.endpointId, native.threadId])
    const catalogThinking = catalogRow?.thinking
    const thread = useNativeThread(api, native.threadId, native.available !== false, session.id,
        getConversationReadingPosition(session.id)?.atBottom === false, catalogThinking, typeof session.thinking === 'boolean' || catalogThinking !== undefined)
    const queryClient = useQueryClient()
    // An unavailable detail disables the thread subscription itself. Retry
    // once when the catalog has an available row, and on fresh row evidence.
    useEffect(() => {
        if (native.available !== false || !catalogRow) return
        const timer = setTimeout(() => {
            void queryClient.invalidateQueries({ queryKey: queryKeys.session(session.id), exact: true }, { cancelRefetch: false })
        }, 1500)
        return () => clearTimeout(timer)
    }, [native.available, catalogRow, queryClient, session.id])
    const { subscribeEvents } = thread
    useEffect(() => subscribeEvents(event => {
        if (event.method === 'thread/name/updated' && event.params.threadId === native.threadId)
            void queryClient.invalidateQueries({ queryKey: queryKeys.session(session.id), exact: true })
    }), [native.threadId, queryClient, session.id, subscribeEvents])
    const { t } = useTranslation()
    const commands = useNativeThreadCommands(api, native.threadId, native.endpointId, native.available !== false && thread.connected, thread.subscribeEvents)
    const commandMenu = useMemo(() => [
        ...(commands.state?.capabilities.plan ? [{ name: 'plan', description: t('nativeCommands.planDescription') }] : []),
        ...(commands.state?.capabilities.goal ? [{ name: 'goal', description: t('nativeCommands.goalDescription') }] : []),
        { name: 'compact', description: t('nativeManagement.compactDescription') },
        { name: 'approve', description: t('nativeManagement.approveDescription') },
        { name: 'recap', description: t('nativeManagement.recapDescription') },
        { name: 'usage', description: t('nativeManagement.usageDescription') },
    ], [commands.state?.capabilities.plan, commands.state?.capabilities.goal, t])
    const unconfirmedPlan = useRef<string | null>(null)
    const queue = useNativeQueue(api, native.threadId, native.available !== false, thread.subscribeEvents)
    const nativeEndpoints = useQuery({ queryKey: ['codex-native', 'endpoints'], queryFn: () => api.getCodexNativeEndpoints(), staleTime: 30_000, retry: false })
    const autocompleteSuggestions = useNativeSuggestions(api, native.threadId, {
        queryClient, cwd: session.metadata?.path,
        endpointId: native.endpointId, sessions: mentionSessions, endpoints: nativeEndpoints.data?.endpoints ?? [],
        commands: commandMenu,
    })
    const observedReplies = useRef(new Map<string, string>())
    const [dismissals] = useState(() => createQuestionDismissals(
        api.getConversationCacheScope?.(), native.endpointId, native.threadId
    ))
    const [dismissed, setDismissed] = useState(dismissals.read)
    const dismissAsyncQuestion = useCallback((id: string) => {
        setDismissed(dismissals.add(id))
    }, [dismissals])
    const turnStateKnown = thread.detail.activeTurn !== undefined
    const activeTurn = record(thread.detail.activeTurn)
    const activeTurnId = activeTurn.status === 'inProgress' && typeof activeTurn.id === 'string' ? activeTurn.id : undefined
    const [viewMode, setViewMode] = useState<'tail' | 'history'>(() => getConversationReadingPosition(session.id)?.atBottom === false ? 'history' : 'tail')
    const reasoningTurnId = thread.includesLiveTail ? activeTurnId : undefined
    const projectLiveItems = useMemo(createNativeItemProjector, [])
    const projected = useMemo(
        () =>
            projectLiveItems(
                thread.items,
                thread.requests,
                turnStateKnown && thread.includesLiveTail,
                observedReplies.current,
                reasoningTurnId,
                dismissed
            ),
        [projectLiveItems, thread.items, thread.requests, turnStateKnown, thread.includesLiveTail, reasoningTurnId, dismissed]
    )
    // Retain answers when their rows leave the window. A discarded render
    // must not answer a question in the committed view.
    useLayoutEffect(() => {
        const observed = observedReplies.current
        for (const [id, answer] of projected.windowReplies) observed.set(id, answer)
        while (observed.size > 300) observed.delete(observed.keys().next().value!)
    }, [projected.windowReplies])
    const [sending, setSending] = useState(false)
    const preview = useNativeSendPreview(thread.items, queue.items)
    const previewMessage = thread.includesLiveTail ? preview.message : null
    const messages = useMemo(() => previewMessage
        ? [...projected.messages, previewMessage] : projected.messages, [projected.messages, previewMessage])
    const historyLocators = useMemo(() => {
        const locators = new Map<string, TimelineHistoryLocator>()
        for (const entry of thread.items) {
            if (!entry.turnId) continue
            const locator: TimelineHistoryLocator = { kind: 'native', turnId: entry.turnId, itemId: entry.item.id }
            for (const suffix of ['', ':call', ':result']) locators.set(`native:${entry.item.id}${suffix}`, locator)
            if (entry.item.type === 'reasoning') nativeReasoningParts(entry.item.summary).forEach((text, index) => {
                if (text.trim()) locators.set(nativeReasoningMessageId(entry.item.id, index), locator)
            })
        }
        return locators
    }, [thread.items])
    const [sendError, setSendError] = useState<ComposerSendError | null>(null)
    const [settingsError, setSettingsError] = useState<string | null>(null)
    const revision = useRef({ items: thread.items, reasoningTurnId, dismissed, value: 0 })
    if (revision.current.items !== thread.items || revision.current.reasoningTurnId !== reasoningTurnId ||
        revision.current.dismissed !== dismissed)
        revision.current = { items: thread.items, reasoningTurnId, dismissed, value: revision.current.value + 1 }
    const detail = record(thread.detail.thread)
    const settings = record(thread.detail.threadSettings ?? { ...detail, ...thread.detail })
    const effort = Object.hasOwn(settings, 'effort') ? settings.effort : settings.reasoningEffort
    const unavailable = native.available === false
    const interruptedTurnId = thread.connected && !queue.items.length && !queue.error &&
        typeof thread.detail.interruptedTurnId === 'string' ? thread.detail.interruptedTurnId : null
    const liveSession = useMemo<Session>(
        () => ({
            ...session,
            active: !unavailable,
            thinking: !unavailable && (
                activeTurn.status === 'inProgress' ||
                ['active', 'running'].includes(nativeState(detail.status)) ||
                (detail.status == null && !turnStateKnown && (catalogThinking ?? session.thinking))
            ),
            model: typeof settings.model === 'string' ? settings.model : session.model,
            serviceTier: settings.serviceTier === null ? 'standard'
                : typeof settings.serviceTier === 'string' ? settings.serviceTier : session.serviceTier,
            modelReasoningEffort:
                typeof effort === 'string' || effort === null
                    ? effort
                    : session.modelReasoningEffort,
            metadata: {
                ...session.metadata!,
                ...(typeof detail.name === 'string' ? { name: detail.name } : {}),
                capabilities: { ...session.metadata?.capabilities, concurrentClients: true, permissionModes: [] },
            },
            agentState: {
                controlledByUser: false,
                codexInterruptedTurnId: interruptedTurnId,
                steeringActive: activeTurn.status === 'inProgress',
                requests: projected.requests,
            },
        }),
        [
            session,
            unavailable,
            turnStateKnown,
            catalogThinking,
            activeTurn.status,
            interruptedTurnId,
            detail.status,
            detail.name,
            settings.model,
            settings.serviceTier,
            settings.effort,
            settings.reasoningEffort,
            projected.requests,
        ]
    )
    const refresh = useCallback(async () => {
        await Promise.all([thread.refreshDetail(), thread.refreshActiveTurn(), thread.latest(viewMode === 'tail')])
    }, [thread.refreshDetail, thread.refreshActiveTurn, thread.latest, viewMode])
    const adapterState = { model: liveSession.model, thread, projectedRequests: projected.requests }
    const committedAdapterState = useRef(adapterState)
    // Interactive operations read the requests from the latest committed view.
    useLayoutEffect(() => { committedAdapterState.current = adapterState })
    const adapter = useMemo(
        () => createNativeSessionApiAdapter(api, {
            sessionId: session.id,
            threadId: native.threadId,
            getState: () => committedAdapterState.current,
            dismissAsyncQuestion,
            setSettingsError,
        }),
        [api, native.threadId, session.id, dismissAsyncQuestion]
    )
    return (
        <SessionChat
            api={adapter}
            autocompleteSuggestions={autocompleteSuggestions}
            session={liveSession}
            contextUsage={thread.contextUsage}
            nativeCapabilities={{
                available: !unavailable,
                connected: thread.connected,
                approvalStatusLabel: getNativeApprovalStatusLabel(settings),
                modeControls: <NativePlanButton commands={commands} disabled={unavailable || !thread.connected} />,
                queueContent: <><NativeManagementResult result={commands.managementResult}
                    pending={commands.pending} disabled={unavailable || !thread.connected} execute={commands.execute} dismiss={commands.dismissManagementResult}
                    recaps={commands.recaps} hideRecap={commands.hideRecap} showRecap={commands.showRecap} cancelRecap={commands.cancelRecap} />
                    <NativeThreadCommandsBar commands={commands} disabled={unavailable || !thread.connected} /><NativeQueuedMessagesBar key={native.threadId} api={api} threadId={native.threadId} queue={queue} connected={thread.connected}
                    activeTurnId={activeTurnId ?? null} /></>,
                onSubmitCommand: text => {
                    const command = parseCodexThreadCommand(text)
                    if (!command) {
                        if (/^\s*\/(compact|recap|usage|approve)(?:\s|$)/i.test(text)) {
                            commands.reportError(t('nativeManagement.invalidArguments'))
                            return 'failed'
                        }
                        return 'unhandled'
                    }
                    if (command.command === 'plan' && command.prompt) {
                        if (unconfirmedPlan.current && splitComposerDraft(unconfirmedPlan.current).body === text) {
                            commands.reportError(t('nativeCommands.unconfirmed'))
                            setSendError({ id: Date.now(), text: unconfirmedPlan.current, message: t('nativeCommands.unconfirmed'),
                                scheduledAt: null, mutationStarted: false, restoreSuppressed: true,
                                action: { label: t('nativeCommands.allowRetry'), onClick: () => { unconfirmedPlan.current = null; setSendError(null) } } })
                            return 'failed'
                        }
                        return 'unhandled'
                    }
                    if (unavailable || !thread.connected) { commands.reportError(t('nativeCommands.disconnected')); return 'failed' }
                    if (command.command === 'goal' && command.action === 'set' && Array.from(command.objective).length > MAX_CODEX_GOAL_OBJECTIVE_CHARS) {
                        commands.reportError(t('nativeCommands.goalTooLong', { max: MAX_CODEX_GOAL_OBJECTIVE_CHARS })); return 'failed'
                    }
                    return commands.execute({ command }).then(() => 'handled' as const, error => error instanceof NativeRecapCanceledError || error instanceof NativeCommandInactiveError ? 'handled' as const : 'failed' as const)
                },
                approvalSettings: <NativeApprovalSettings
                    settings={settings}
                    disabled={unavailable || !thread.connected}
                    onChange={adapter.setNativeApprovalSettings}
                />,
            }}
            messages={messages}
            historyLocators={historyLocators}
            nativeHistoryDirection={thread.historyDirection}
            onHydrateHistoryRow={async (locator, isCurrent = () => true) => {
                if (locator.kind !== 'native') return false
                const found = await thread.seekTurn(locator.turnId, locator.itemId,
                    entries => isCurrent() && entries.some(entry => entry.item.id === locator.itemId))
                if (found) setViewMode('history')
                return found
            }}
            messagesWarning={settingsError || (native.error ?? thread.error) || null}
            hasMoreMessages={Boolean(thread.cursor)}
            hasNewerMessages={thread.hasNewer}
            isSyncingTail={thread.loading}
            cachedTailFirstFrame={thread.cachedTailFirstFrame}
            isLoadingMoreMessages={thread.olderLoading}
            isSending={sending}
            viewMode={viewMode}
            messagesVersion={revision.current.value}
            historyVersion={revision.current.value}
            tailRevision={revision.current.value}
            onBack={onBack}
            onRefresh={refresh}
            onCancelLoadMore={thread.cancelOlder}
            canContinueHistoryEdge={thread.canContinueHistoryEdge}
            onPrefetchHistory={thread.prefetch}
            conversationHistoryRevision={thread.historyResetRevision}
            onLoadNewer={async (beforeApply) => {
                let appliedVersion = revision.current.value
                let addedRenderableCount = 0
                const blocks = (messages: typeof projected.messages) => reduceChatBlocks(
                    messages.map(normalizeDecryptedMessage).filter((message): message is NormalizedMessage => message !== null),
                    { requests: projected.requests }
                ).blocks
                const previousIds = new Set(blocks(projected.messages).map(block => block.id))
                const applied = await thread.newer(entries => {
                    appliedVersion = revision.current.value + 1
                    if (beforeApply && !beforeApply(appliedVersion)) return false
                    addedRenderableCount = blocks(projectNativeItems(entries, thread.requests, turnStateKnown, observedReplies.current).messages)
                        .filter(block => !previousIds.has(block.id)).length
                    return true
                })
                if (!applied) return { kind: 'stopped', reason: 'exhausted' }
                setViewMode('history')
                return { kind: 'applied', historyVersion: appliedVersion, hasMore: applied.hasMore, addedRenderableCount }
            }}
            onLocateNativeHistoryTurn={async (turnId, itemId, targetMessageId, isCurrent = () => true) => {
                const found = await thread.seekTurn(turnId, itemId, entries => isCurrent() && containsOutlineTarget(entries, targetMessageId))
                if (found) {
                    setViewMode('history')
                }
                return found
            }}
            onLoadMore={async (beforeApply) => {
                let appliedVersion = revision.current.value
                let addedRenderableCount = 0
                const blocks = (messages: typeof projected.messages) =>
                    reduceChatBlocks(
                        messages
                            .map(normalizeDecryptedMessage)
                            .filter((message): message is NormalizedMessage => message !== null),
                        { requests: projected.requests }
                    ).blocks
                const previousIds = new Set(blocks(projected.messages).map((block) => block.id))
                const applied = await thread.older((entries) => {
                    appliedVersion = revision.current.value + 1
                    if (beforeApply && !beforeApply(appliedVersion)) return false
                    addedRenderableCount = blocks(
                        projectNativeItems(
                            entries,
                            thread.requests,
                            turnStateKnown,
                            observedReplies.current
                        ).messages
                    ).filter((block) => !previousIds.has(block.id)).length
                    return true
                })
                if (!applied) return { kind: 'stopped', reason: 'exhausted' }
                setViewMode('history')
                return {
                    kind: 'applied',
                    historyVersion: appliedVersion,
                    hasMore: Boolean(applied.nextCursor),
                    addedRenderableCount,
                }
            }}
            onViewModeChange={(mode) => {
                setViewMode(mode)
                if (mode === 'tail') thread.followTail()
                else thread.browseHistory()
            }}
            onJumpToTail={() => { setViewMode('tail'); void thread.latest(true) }}
            onSend={async (text, attachments, scheduledAt, deliveryMode) => {
                if (sending || unavailable) return false
                if (scheduledAt) throw new Error('Native scheduled messages are unavailable')
                const attemptId = randomId()
                const steerTarget = deliveryMode !== 'queue' && !attachments?.length && !queue.items.length
                    && !Object.keys(projected.requests).length && thread.detail.activeTurn != null
                    ? nativeAsyncReplyTurn(thread.detail.activeTurn) : undefined
                const annotated = splitComposerDraft(text)
                const command = parseCodexThreadCommand(annotated.body)
                if (!command && /^\s*\/(compact|recap|usage|approve)(?:\s|$)/i.test(annotated.body)) {
                    commands.reportError(t('nativeManagement.invalidArguments'))
                    return false
                }
                if (command && (command.command !== 'plan' || !command.prompt)) {
                    commands.reportError(t('nativeCommands.managementOnly'))
                    return false
                }
                if (command && unconfirmedPlan.current === text) { commands.reportError(t('nativeCommands.unconfirmed')); return false }
                if (!preview.begin(optimisticUserMessage({ localId: attemptId, createdAt: Date.now(), text,
                    attachments, deliveryMode: deliveryMode ?? 'queue' }))) return false
                if (viewMode !== 'tail' || !thread.includesLiveTail) { setViewMode('tail'); void thread.latest(true) }
                let commandPosted = false
                const accept = () => {
                    preview.accept(attemptId, Promise.allSettled([thread.refreshAfterSend(), queue.refresh()]))
                    return { attemptId }
                }
                setSending(true)
                setSendError(null)
                try {
                    // The daemon already owns the upload. Keep previews local.
                    const files = attachments?.length ? { attachments: attachments.map(({ path }) => ({ path })) } : {}
                    if (command?.command === 'plan' && command.prompt) {
                        const prompt = await nativeThreadReferenceMessage(api, native, serializeComposerDraft({ ...annotated, body: command.prompt }), nativeEndpoints.data?.endpoints)
                        commandPosted = true
                        await commands.execute({ command: { ...command, prompt }, clientId: attemptId, ...files })
                        return accept()
                    }
                    // Bind the intent to the turn visible at submit time, even while loading the Hub setting.
                    if (steerTarget && !deliveryMode) {
                        const settings = await queryClient.fetchQuery({
                            queryKey: queryKeys.hubSettings, queryFn: () => api.getHubSettings(),
                            staleTime: 30_000, retry: false,
                        }).catch(() => null)
                        deliveryMode = settings?.followUpDefault ?? 'queue'
                    }
                    const message = await nativeThreadReferenceMessage(api, native, text, nativeEndpoints.data?.endpoints)
                    // Resolving mentions and the default delivery mode can outlive the turn.
                    const expectedTurnId = deliveryMode === 'steer' && steerTarget &&
                        nativeAsyncReplyTurn(committedAdapterState.current.thread.detail.activeTurn) === steerTarget
                        ? steerTarget : undefined
                    const result = await api.codexNativeAction(native.threadId, 'messages', {
                        text: message,
                        clientId: attemptId,
                        ...files,
                        ...(expectedTurnId ? { expectedTurnId, queueIfTurnEnded: true } : {}),
                    })
                    if (result.startError)
                        setSendError({
                            id: Date.now(),
                            text: '',
                            message: `Accepted by Codex: ${String(result.startError)}`,
                            action: null,
                            scheduledAt: null,
                            mutationStarted: true,
                            restoreSuppressed: true,
                        })
                    return accept()
                } catch (error) {
                    if (preview.confirmed(attemptId)) return accept()
                    preview.reject(attemptId)
                    if (error instanceof NativeCommandInactiveError) return false
                    const uncertain = commandPosted && (isNativeCommandSubmissionUnconfirmed(error) || !(error instanceof ApiError) || error.status >= 500)
                    if (uncertain) { unconfirmedPlan.current = text; void queue.refresh() }
                    setSendError({
                        id: Date.now(),
                        text,
                        message: uncertain ? t('nativeCommands.unconfirmed') : String(error),
                        action: uncertain ? { label: t('nativeCommands.allowRetry'), onClick: () => { unconfirmedPlan.current = null; setSendError(null) } } : null,
                        scheduledAt: null,
                        mutationStarted: true,
                        restoreSuppressed: false,
                    })
                    return false
                } finally {
                    preview.finish(attemptId)
                    setSending(false)
                }
            }}
            sendError={sendError}
            onClearSendError={() => setSendError(null)}
            initialOutlineOpen={outline}
        />
    )
}
