import type { ApiClient } from '@/api/client'
import type { Session } from '@/types/api'
import type { CodexApprovalPolicy, CodexApprovalsReviewer } from '@hapi/protocol'
import { resolveCodexModel } from '@/lib/codexModelCapabilities'
import { randomId } from '@/lib/randomId'
import { nativeModelSummaries } from './nativeModels'
import { toAppServerServiceTier } from '@hapi/protocol/codexNativeModels'
import { nativeAsyncReplyTurn, record } from './presentation'
import { isNativeAsyncQuestionRequest } from '@/lib/nativeQuestionReply'
import { computerUseApproval, type ComputerUsePersist } from './computerUseApproval'
import type { useNativeThread } from './useNativeThread'
import type { projectNativeItems } from './projectNativeItems'

type SupportedOperation =
    | 'askSideQuestion'
    | 'cancelSideQuestion'
    | 'getSessionCodexModels'
    | 'getConversationOutline'
    | 'getCodexNativeTurnContext'
    | 'renameSession'
    | 'archiveSession'
    | 'uploadFile'
    | 'deleteUploadFile'
    | 'abortSession'
    | 'continueCodexTurn'
    | 'setModel'
    | 'setModelReasoningEffort'
    | 'setServiceTier'
    | 'approvePermission'
    | 'approveComputerUse'
    | 'denyPermission'
    | 'setNativeApprovalSettings'
export type NativeApprovalSettingsPatch = {
    approvalPolicy?: CodexApprovalPolicy
    approvalsReviewer?: CodexApprovalsReviewer
}
export type NativeSessionApiAdapter = ApiClient & {
    approveComputerUse: (requestId: string, persist: ComputerUsePersist) => Promise<void>
    setNativeApprovalSettings: (patch: NativeApprovalSettingsPatch) => Promise<void>
}
type AdapterState = {
    model: Session['model']
    thread: Pick<
        ReturnType<typeof useNativeThread>,
        'requests' | 'detail' | 'refreshDetail' | 'applySettings'
    >
    projectedRequests: ReturnType<typeof projectNativeItems>['requests']
}
type AdapterOptions = {
    dismissAsyncQuestion?: (requestId: string) => void
    sessionId: string
    threadId: string
    getState: () => AdapterState
    setSettingsError: (error: string | null) => void
}

// Only these non-conversation services may delegate to the original client.
// New methods are denied until deliberately classified here or implemented below.
const GLOBAL_OPERATIONS = [
    'authenticate',
    'bind',
    'getSessions',
    'getSession',
    'getHealth',
    'getPushVapidPublicKey',
    'subscribePushNotifications',
    'unsubscribePushNotifications',
    'setVisibility',
    'getMachines',
    'renameMachine',
    'getSqliteStorageUsage',
    'getHubSettings',
    'updateHubSettings',
    'getUsageSummary',
    'restartMachineRunner',
    'listMachineDirectory',
    'getMachineAgentAvailability',
    'checkMachinePathsExists',
    'spawnSession',
    'getMachineAgyModels',
    'getMachineDshModels',
    'getMachinePiModels',
    'getMachineCodexModels',
    'getMachineCursorModels',
    'getMachineOpencodeModelsForCwd',
    'getMachineOpencodeModelVariants',
    'getMachineGrokModelsForCwd',
    'getMachineCopilotModelsForCwd',
    'getMachineKimiModelsForCwd',
    'fetchVoiceToken',
    'fetchVoices',
    'sendVoiceTelemetry',
    'getAuthToken',
    'getConversationCacheScope',
    'fetchVoiceBackend',
    'fetchTranscriptionProviders',
    'fetchTranscriptionCredentials',
    'updateTranscriptionCredentials',
    'transcribeVoice',
    'fetchRealtimeTranscriptionToken',
    'fetchQwenToken',
    'fetchGeminiToken',
    'getCodexNativeStatus',
    'withCodexNativeEndpoint',
    'getCodexNativeEndpoints',
    'resolveCodexNativeThreadReference',
    'createCodexNativeThread',
    'readCodexNativeFile',
    'createSessionMediaUrl',
    'readCodexNativeDirectory',
    'getCodexNativeThreads',
    'getCodexNativeThread',
    'getCodexNativeActiveTurn',
    'uploadCodexNativeFile',
    'deleteCodexNativeUpload',
    'getCodexNativeItems',
    'getCodexNativeItem',
    'getCodexNativeTurnItems',
    'getCodexNativeModels',
    'getCodexNativeQueue',
    'codexNativeAction',
    'streamCodexNativeEvents',
] as const satisfies readonly (keyof ApiClient)[]

export function createNativeSessionApiAdapter(
    target: ApiClient,
    options: AdapterOptions
): NativeSessionApiAdapter {
    const { sessionId, threadId, getState, setSettingsError } = options
    const sendingAnswers = new Map<string, Promise<unknown>>()
    const dismissAsyncQuestion = options.dismissAsyncQuestion
    const nativeAction = (
        action: 'settings' | 'interrupt' | 'continue' | `requests/${string}`,
        payload: Record<string, unknown>
    ) => target.codexNativeAction(threadId, action, payload)
    async function applySettings(patch: Record<string, unknown>) {
        setSettingsError(null)
        try {
            const result = await nativeAction('settings', patch)
            getState().thread.applySettings(record(result.applied))
        } catch (error) {
            setSettingsError(error instanceof Error ? error.message : String(error))
            throw error
        }
    }
    async function changeSettings(
        property: 'setModel' | 'setModelReasoningEffort',
        value: unknown
    ) {
        setSettingsError(null)
        try {
            const models = nativeModelSummaries((await target.getCodexNativeModels()).data)
            const selected = resolveCodexModel(
                models,
                property === 'setModel'
                    ? typeof value === 'string'
                        ? value
                        : null
                    : getState().model
            )
            const patch: Record<string, string> = {}
            if (property === 'setModel') {
                if (!selected) throw new Error('Native model is unavailable')
                patch.model = selected.id
            } else {
                const effort = typeof value === 'string' ? value : selected?.defaultReasoningEffort
                if (!effort)
                    throw new Error(
                        'The native model does not advertise a default reasoning effort'
                    )
                patch.effort = effort
            }
            const result = await nativeAction('settings', patch)
            getState().thread.applySettings(record(result.applied))
        } catch (error) {
            setSettingsError(error instanceof Error ? error.message : String(error))
            throw error
        }
    }
    async function answerRequest(
        property: 'approvePermission' | 'denyPermission',
        requestId: string,
        options?: unknown,
        persist?: ComputerUsePersist
    ) {
        const { projectedRequests, thread } = getState()
        if (isNativeAsyncQuestionRequest(requestId)) {
            const questions = record(projectedRequests[requestId]?.arguments).questions
            // A live update may have removed the question before this old form's
            // click is handled. Closing it does not send another answer.
            if (!Array.isArray(questions)) return
            if (property === 'denyPermission') {
                dismissAsyncQuestion?.(requestId)
                return
            }
            const answers = record(record(options).answers)
            const replies = questions.map(record).map((question) => {
                const value = answers[String(question.id)]
                const selected = Array.isArray(value) ? value : record(value).answers
                return {
                    questionItemId: question.id,
                    question: question.question,
                    answer: Array.isArray(selected) ? selected.map(String).join('\n') : '',
                }
            }).filter(reply => reply.answer.trim().length > 0)
            if (!replies.length) return
            const pending = sendingAnswers.get(requestId)
            if (pending) {
                await pending
                return
            }
            const expectedTurnId = nativeAsyncReplyTurn(thread.detail.activeTurn)
            const sending = target.codexNativeAction(threadId, 'messages', {
                text: `<send_user_message_question_reply>\n${JSON.stringify(replies)}\n</send_user_message_question_reply>`,
                clientId: randomId(),
                ...(expectedTurnId ? { expectedTurnId } : {}),
            })
            sendingAnswers.set(requestId, sending)
            try {
                await sending
            } finally {
                sendingAnswers.delete(requestId)
            }
            return
        }
        const request = thread.requests.find((value) => String(value.id) === requestId)
        if (!request) return
        const appApproval = computerUseApproval(request)
        if (persist !== undefined && !appApproval?.persist.includes(persist))
            throw new Error('This Computer Use approval scope is unavailable')
        if (appApproval) {
            const allow = property === 'approvePermission'
            const decision = record(options).decision
            if (decision !== undefined && decision !== (allow ? 'approved' : 'denied'))
                throw new Error('This Computer Use prompt accepts only Allow or Deny')
            await nativeAction(`requests/${encodeURIComponent(requestId)}`, {
                result: allow
                    ? { action: 'accept', content: {}, ...(persist ? { _meta: { persist } } : {}) }
                    : { action: 'decline', content: null },
            })
            return
        }
        const isQuestion = request.method === 'item/tool/requestUserInput'
        const isApproval =
            request.method === 'item/commandExecution/requestApproval' ||
            request.method === 'item/fileChange/requestApproval'
        if (!isQuestion && !isApproval)
            throw new Error(`HAPI cannot handle this request: ${request.method}`)
        const supplied = record(options)
        if (isQuestion) {
            const answers = Object.fromEntries(
                Object.entries(record(supplied.answers)).map(([questionId, value]) => {
                    const selected = Array.isArray(value) ? value : record(value).answers
                    return [
                        questionId,
                        { answers: Array.isArray(selected) ? selected.map(String) : [] },
                    ]
                })
            )
            await nativeAction(`requests/${encodeURIComponent(requestId)}`, { result: { answers } })
        } else {
            const requestedDecision = supplied.decision
            const decision =
                requestedDecision === 'approved_for_session'
                    ? 'acceptForSession'
                    : requestedDecision === 'abort'
                      ? 'cancel'
                      : requestedDecision === 'denied'
                        ? 'decline'
                        : requestedDecision === 'approved'
                          ? 'accept'
                          : property === 'denyPermission'
                            ? 'decline'
                            : 'accept'
            await nativeAction(`requests/${encodeURIComponent(requestId)}`, {
                result: { decision },
            })
        }
    }
    const operations = {
        askSideQuestion: async (_id, payload) => target.askNativeSideQuestion(threadId, payload),
        cancelSideQuestion: async (_id, clientId) => target.cancelNativeSideQuestion(threadId, clientId),
        getCodexNativeTurnContext: async (_id, turnId, itemId, signal) =>
            target.getCodexNativeTurnContext(threadId, turnId, itemId, signal),
        getConversationOutline: async (_id, page, stopIds) => {
            if (page.kind !== 'native-turns') {
                throw new Error('Native outlines require a turn-summary continuation')
            }
            return target.getConversationOutline(threadId, page, stopIds)
        },
        setNativeApprovalSettings: applySettings,
        setServiceTier: async (_id, value) => {
            const serviceTier = toAppServerServiceTier(value)
            if (serviceTier === undefined) throw new Error('Unknown Codex service tier')
            await applySettings({ serviceTier })
        },
        getSessionCodexModels: async () => ({
            success: true,
            models: nativeModelSummaries((await target.getCodexNativeModels()).data),
        }),
        renameSession: async (_id, name) => target.renameSession(sessionId, name),
        archiveSession: async () => target.archiveSession(sessionId),
        uploadFile: async (_id, filename, content, mimeType) =>
            target.uploadCodexNativeFile(threadId, filename, content, mimeType),
        deleteUploadFile: async (_id, path) =>
            target.deleteCodexNativeUpload(threadId, path),
        continueCodexTurn: async (_id, turnId) => {
            await nativeAction('continue', { turnId })
        },
        abortSession: async () => {
            await nativeAction('interrupt', {})
            await getState().thread.refreshDetail()
        },
        setModel: async (_id, value) => changeSettings('setModel', value),
        setModelReasoningEffort: async (_id, value) =>
            changeSettings('setModelReasoningEffort', value),
        approvePermission: async (_id, requestId, options) =>
            answerRequest('approvePermission', requestId, options),
        approveComputerUse: async (requestId, persist) =>
            answerRequest('approvePermission', requestId, undefined, persist),
        denyPermission: async (_id, requestId, options) =>
            answerRequest('denyPermission', requestId, options),
    } satisfies Pick<NativeSessionApiAdapter, SupportedOperation>
    const globals: ReadonlySet<PropertyKey> = new Set(GLOBAL_OPERATIONS)
    return new Proxy(target, {
        get(client, property) {
            if (Object.hasOwn(operations, property))
                return operations[property as SupportedOperation]
            const value: unknown = Reflect.get(client, property, client)
            if (typeof value !== 'function') return value
            if (globals.has(property)) return value.bind(client)
            return () => {
                throw new Error('This operation is unavailable for native Codex conversations')
            }
        },
    }) as NativeSessionApiAdapter
}
