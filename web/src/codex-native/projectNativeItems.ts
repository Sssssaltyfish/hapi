import type { DecryptedMessage, Session } from '@/types/api'
import { nativeItemFinished, nativeQuestionReplies, nativeText, record } from './presentation'
import { codexCommandInput, codexToolFailed } from '@/chat/codexTools'
import type { NativeItemEntry, NativeRecord, NativeRequest } from './types'
import { nativeCollaborationTool, nativeSubagentEvent } from './nativeCollaboration'
import { nativeReasoningMessageId, nativeReasoningParts } from './nativeReasoning'
import { isInlineMediaPath } from '@/lib/mediaPreview'
import { getInlineMediaMimeType } from '@/lib/generatedInlineMedia'
import { projectNativeUserInput } from './userAttachments'
import { BROWSER_USE_APPROVAL, COMPUTER_USE_APPROVAL, computerUseApproval } from './computerUseApproval'
import { NATIVE_REQUEST_PREFIX } from '@/lib/native-response-groups'

function latestActiveReasoning(entries: NativeItemEntry[], activeTurnId?: string) {
    if (!activeTurnId) return
    for (let entryIndex = entries.length - 1; entryIndex >= 0; entryIndex--) {
        const { item, turnId } = entries[entryIndex]
        if (turnId !== activeTurnId) continue
        if (item.type === 'userMessage' || (item.type === 'steeringUserMessage' && item.status === 'accepted') ||
            (item.type === 'agentMessage' && (item.phase === 'commentary' || item.phase === 'final_answer' || nativeText(item.text).trim())) ||
            (item.type === 'plan' && nativeText(item.text).trim())) return
        if (item.type !== 'reasoning') continue
        if (nativeItemFinished(entries[entryIndex])) return
        const parts = nativeReasoningParts(item.summary)
        for (let index = parts.length - 1; index >= 0; index--) {
            if (parts[index]?.trim()) return { entry: entries[entryIndex], id: nativeReasoningMessageId(item.id, index) }
        }
    }
    return undefined
}

type PendingRequests = NonNullable<NonNullable<Session['agentState']>['requests']>
type QuestionState = {
    requestId: string
    canAsk: boolean
    replies: Map<string, string | undefined>
    request?: PendingRequests[string]
}
type ProjectionCache = WeakMap<NativeItemEntry, {
    messages: DecryptedMessage[]
    activeReasoningId?: string
    planStreaming: boolean
    question?: QuestionState
}>

/** Reuse the projection of immutable entries retained by this native chat. */
export function createNativeItemProjector() {
    const cache: ProjectionCache = new WeakMap()
    return (
        entries: NativeItemEntry[], requests: NativeRequest[], canAnswerAsync?: boolean,
        observedReplies?: ReadonlyMap<string, string>, activeTurnId?: string,
        dismissed?: ReadonlySet<string>,
    ) => {
        // A reply may be visible before its question, or survive a page
        // eviction in observedReplies. Resolve the current window only once.
        const windowReplies = nativeQuestionReplies(entries)
        const projection = projectNativeItems(entries, requests, canAnswerAsync, observedReplies, activeTurnId, cache, dismissed, windowReplies)
        return { ...projection, windowReplies }
    }
}

/** Presentation only. No native record is imported into HAPI storage. */
export function projectNativeItems(
    entries: NativeItemEntry[],
    requests: NativeRequest[],
    canAnswerAsync = true,
    observedReplies: ReadonlyMap<string, string> = new Map(),
    activeTurnId?: string,
    cache?: ProjectionCache,
    dismissed?: ReadonlySet<string>,
    windowReplies?: ReadonlyMap<string, string>,
) {
    const messages: DecryptedMessage[] = []
    const pending: PendingRequests = {}
    const activeReasoning = latestActiveReasoning(entries, activeTurnId)
    // Older turns remain readable, but their questions must never steer a newer turn.
    const questionTurn = activeTurnId ?? entries.findLast(entry => entry.turnId)?.turnId
    const canAsk = (entry: NativeItemEntry, requestId: string) =>
        canAnswerAsync && !dismissed?.has(requestId) && (!entry.turnId || entry.turnId === questionTurn)
    const answerFor = (id: string) => (windowReplies ??= nativeQuestionReplies(entries)).get(id) ?? observedReplies.get(id)
    const questionCurrent = (entry: NativeItemEntry, state: QuestionState) => {
        if (state.canAsk !== canAsk(entry, state.requestId)) return false
        for (const [id, answer] of state.replies) if (answerFor(id) !== answer) return false
        return true
    }
    const add = (id: string, timestamp: number, body: NativeRecord, user = false, localId = id) => {
        messages.push({
            id,
            localId,
            seq: null,
            createdAt: timestamp,
            invokedAt: timestamp,
            content: user
                ? {
                      role: 'user',
                      content: { type: 'text', text: body.text, ...(body.attachments ? { attachments: body.attachments } : {}) },
                      meta: { sentFrom: 'cli' },
                  }
                : {
                      role: 'agent',
                      content: { type: 'codex', data: { ...body, id } },
                      meta: {
                          sentFrom: 'cli',
                          nativeCodexRecord: true,
                          ...(typeof body.turn_id === 'string' ? {
                              codexTurnId: body.turn_id,
                          } : {}),
                          ...(body.nativeMessagePhase === 'commentary' || body.nativeMessagePhase === 'final_answer'
                              ? { nativeCodexMessagePhase: body.nativeMessagePhase } : {}),
                          ...(typeof body.nativeResponseItemId === 'string'
                              ? { nativeCodexResponseItemId: body.nativeResponseItemId } : {}),
                          ...(typeof body.nativeReasoningSummaryIndex === 'number'
                              ? { nativeReasoningSummaryIndex: body.nativeReasoningSummaryIndex, nativeReasoningActive: body.nativeReasoningActive === true } : {}),
                      },
                  },
        })
    }
    const tool = (
        id: string,
        at: number,
        name: string,
        input: unknown,
        output: unknown,
        complete: boolean,
        turnId?: string,
        completedAt?: number | null,
        isError = false
    ) => {
        add(`${id}:call`, at, { type: 'tool-call', name, callId: id, input, turn_id: turnId })
        if (complete)
            add(`${id}:result`, completedAt ?? at, {
                type: 'tool-call-result',
                callId: id,
                output,
                is_error: isError,
                turn_id: turnId,
            })
    }
    for (const entry of entries) {
        const { item } = entry
        const activeReasoningId = activeReasoning?.entry === entry ? activeReasoning.id : undefined
        // Older plan items may have neither a status nor a timestamp.
        const planStreaming = item.type === 'plan' && activeTurnId !== undefined && entry.turnId === activeTurnId
            && !nativeItemFinished(entry)
        // Question tools depend on replies and runtime state outside this entry.
        const cached = cache?.get(entry)
        if (cached && cached.activeReasoningId === activeReasoningId && cached.planStreaming === planStreaming &&
            (!cached.question || questionCurrent(entry, cached.question))) {
            if (cached.question?.request) pending[cached.question.requestId] = cached.question.request
            for (const message of cached.messages) messages.push(message)
            continue
        }
        let questionState: QuestionState | undefined
        const completed = nativeItemFinished(entry)
        const messageStart = messages.length
        const id = `native:${item.id}`
        const historyOutput = item.historyOutput && entry.turnId
            ? { source: 'native', turnId: entry.turnId, itemId: item.id,
                ...(record(item.historyOutput).kind === 'media' && { kind: 'media' }) } : undefined
        const at = entry.startedAtMs ?? entry.observedAtMs ?? entry.completedAtMs ?? 0
        // When the daemon omits both timestamps, use the two local observations
        // together rather than reporting the start time as the completion.
        const end = entry.completedAtMs ?? (entry.startedAtMs == null ? entry.observedCompletedAtMs : undefined)
        const savedPath = item.type === 'imageGeneration' && completed && item.status !== 'failed'
            && typeof item.savedPath === 'string' && item.savedPath.trim() ? item.savedPath : undefined
        const collaboration = item.type === 'collabAgentToolCall' ? nativeCollaborationTool(item) : null
        if (item.type === 'userMessage' || item.type === 'steeringUserMessage') {
            if (item.type === 'steeringUserMessage' && item.status !== 'accepted') continue
            const { text, attachments } = projectNativeUserInput(item.content ?? item.input)
            if (text || attachments.length) add(id, at, { text, ...(attachments.length ? { attachments } : {}) }, true, typeof item.clientId === 'string' ? item.clientId : id)
        } else if (item.type === 'agentMessage') {
            const text = nativeText(item.text)
            if (text) add(id, at, {
                type: 'message', message: text, turn_id: entry.turnId, nativeResponseItemId: item.id,
                nativeMessagePhase: item.phase,
            })
            if (Array.isArray(item.questions)) {
                const requestId = `native-async:${item.id}`
                questionState = { requestId, canAsk: canAsk(entry, requestId), replies: new Map() }
                const questions = item.questions.map((value, index) => {
                    const question = record(value)
                    return {
                        id: JSON.stringify(['request_user_input_async', item.id, index]),
                        header: String(question.title ?? ''),
                        question: String(question.title ?? ''),
                        isOther: Array.isArray(question.options) && question.options.length > 0,
                        options: Array.isArray(question.options)
                            ? question.options.map((label) => ({
                                  label: String(label),
                                  description: '',
                              }))
                            : [],
                    }
                })
                const answers: Record<string, { answers: string[] }> = {}
                const unanswered: typeof questions = []
                for (const question of questions) {
                    const answer = answerFor(question.id)
                    questionState.replies.set(question.id, answer)
                    if (answer === undefined) unanswered.push(question)
                    else answers[question.id] = { answers: [answer] }
                }
                const actionable = unanswered.length > 0 && questionState.canAsk
                const input = { questions: unanswered.length ? unanswered : questions }
                tool(
                    requestId,
                    at,
                    'request_user_input',
                    input,
                    { answers },
                    !actionable,
                    entry.turnId,
                    end
                )
                if (actionable) {
                    pending[requestId] = {
                        tool: 'request_user_input',
                        toolCallId: requestId,
                        arguments: input,
                        createdAt: at,
                    }
                    questionState.request = pending[requestId]
                }
            }
        } else if (savedPath) {
            const inline = isInlineMediaPath(savedPath)
            const mimeType = inline && typeof item.mimeType === 'string' && /^image\/[a-z0-9.+-]+$/i.test(item.mimeType)
                ? item.mimeType : getInlineMediaMimeType(savedPath) ?? 'image/png'
            const fileName = inline ? 'generated-image.' + mimeType.slice(6) : savedPath.split(/[\\/]/).pop() || 'generated-image'
            add(id, at, {
                type: 'generated-image', imageId: item.id, nativeFilePath: savedPath, fileName,
                mimeType,
                turn_id: entry.turnId,
            })
        } else if (item.type === 'reasoning') {
            nativeReasoningParts(item.summary).forEach((text, index) => {
                if (!text.trim()) return
                const summaryId = nativeReasoningMessageId(item.id, index)
                add(summaryId, at, {
                    type: 'reasoning', message: text, turn_id: entry.turnId, nativeResponseItemId: item.id,
                    nativeReasoningSummaryIndex: index, nativeReasoningActive: summaryId === activeReasoningId,
                })
            })
        } else if (item.type === 'commandExecution') {
            const input = { ...codexCommandInput(item), call_id: item.id }
            tool(id, at, 'CodexBash', input, {
                ...input,
                type: 'exec_command_end',
                ...(historyOutput ? { historyOutput } : {}),
                status: item.status,
                error: item.error,
                stdout: item.aggregatedOutput ?? item.aggregated_output ?? item.output ?? item.stdout ?? '',
                stderr: item.stderr,
                exit_code: item.exitCode ?? item.exit_code,
                duration_ms: item.durationMs ?? item.duration_ms,
            }, completed, entry.turnId, end, codexToolFailed(item))
        } else if (item.type === 'fileChange') {
            // Keep ordered V2 changes, including multiple edits to the same path.
            tool(id, at, 'CodexPatch', {
                changes: item.changes ?? item.change ?? item.diff,
                auto_approved: item.autoApproved ?? item.auto_approved,
            }, {
                status: item.status, success: item.success, stdout: item.stdout ?? item.output,
                stderr: item.stderr, error: item.error,
            }, completed, entry.turnId, end, codexToolFailed(item))
        } else if (item.type === 'mcpToolCall') {
            tool(id, at, `mcp__${item.server}__${item.tool}`, item.arguments ?? {},
                item.error ?? (historyOutput ? { ...record(item.result), historyOutput } : item.result),
                completed, entry.turnId, end, codexToolFailed(item))
        } else if (item.type === 'subAgentActivity') {
            const event = nativeSubagentEvent(item)
            if (event) {
                add(id, at, { ...event, turn_id: entry.turnId })
            }
        } else if (collaboration) {
            tool(id, at, collaboration.name, collaboration.input, collaboration.output,
                completed, entry.turnId, end, codexToolFailed(item))
        } else if (item.type === 'plan') {
            const text = nativeText(item.text)
            if (text.trim()) tool(id, at, 'ExitPlanMode', { plan: text }, null, !planStreaming, entry.turnId, end)
        } else {
            tool(
                id,
                at,
                String(item.tool ?? item.type),
                item.arguments ?? item,
                item.result ?? item.output ?? item.error ?? item,
                completed,
                entry.turnId,
                end,
                codexToolFailed(item)
            )
        }
        cache?.set(entry, { messages: messages.slice(messageStart), activeReasoningId, planStreaming, question: questionState })
    }
    for (const request of requests) {
        const id = String(request.id)
        const appApproval = computerUseApproval(request)
        const source = !appApproval && request.params.itemId ? entries.find((entry) => entry.item.id === request.params.itemId) : undefined
        const at =
            source?.startedAtMs ??
            source?.completedAtMs ??
            (typeof request.params.createdAt === 'number'
                ? request.params.createdAt
                : request.receivedAt)
        const name =
            request.method === 'item/tool/requestUserInput'
                ? 'request_user_input'
                : request.method === 'item/commandExecution/requestApproval'
                  ? 'CodexBash'
                  : request.method === 'item/fileChange/requestApproval'
                    ? 'CodexPatch'
                    : appApproval ? (appApproval.origin ? BROWSER_USE_APPROVAL : COMPUTER_USE_APPROVAL) : 'native_request_unsupported'
        const toolId = source ? `native:${source.item.id}` : name === 'native_request_unsupported' ? id : NATIVE_REQUEST_PREFIX + id
        const args = appApproval ?? request.params
        if (!source && at !== undefined)
            tool(
                toolId,
                at,
                name,
                { ...args, nativeRequestReceivedAt: request.receivedAt },
                name === 'native_request_unsupported'
                    ? `HAPI cannot handle this request: ${request.method}`
                    : null,
                name === 'native_request_unsupported'
            )
        if (name !== 'native_request_unsupported')
            pending[id] = {
                tool: name,
                toolCallId: toolId,
                arguments: args,
                createdAt: at,
            }
    }
    return { messages, requests: pending }
}
