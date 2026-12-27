import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { SessionBootstrapResult } from '@/agent/sessionFactory';
import type { ApiSessionClient } from '@/api/apiSession';
import { SESSION_KEEP_ALIVE_INTERVAL_MS } from '@/api/keepAlive';
import { logger } from '@/ui/logger';
import { withRetry } from '@/utils/time';
import { listSlashCommands } from '@/modules/common/slashCommands';
import { normalizeCodexModel } from '@/modules/common/codexModels';
import { formatAttachmentsForClaude, formatMessageWithAttachments } from '@/utils/attachmentFormatter';
import { codexAnnotatedRequest } from '@hapi/protocol/codexInputContext';
import { RPC_METHODS } from '@hapi/protocol/rpcMethods';
import { SideQuestionCancelRequestSchema, SideQuestionRequestSchema, SideQuestions } from '@hapi/protocol/sideQuestion';
import { CodexGoalControlRequestSchema, type CodexGoalControlRequest, type CodexGoalControlResult } from '@hapi/protocol/codexGoalControl';
import { ThreadGoalSchema, type ThreadGoal } from '@hapi/protocol/schemas';
import { ImplementCodexPlanRequestSchema, type ImplementCodexPlanResult } from '@hapi/protocol/apiTypes';
import { CodexAppServerClient, isIndeterminateError } from '../codexAppServerClient';
import { buildHapiMcpBridge, type HapiMcpBridge } from '../utils/buildHapiMcpBridge';
import { buildUserInputFromMessage } from '../utils/appServerConfig';
import { resolveCodexPermissionModeConfig } from '../utils/permissionModeConfig';
import { resolveCodexSlashCommand } from '../utils/slashCommands';
import { parseReasoningEffortValue } from '../utils/reasoningEffort';
import { SharedCodexPermissions } from './permissions';
import { SharedCodexAsyncQuestions } from './asyncQuestions';
import { SharedCodexQueue } from './queue';
import { SharedCodexProjection, inputText, userMessageDisplayText } from './projection';
import { getCodexSystemPrompt } from '../utils/systemPrompt';
import { record, string } from './gateway';
import { initializeSharedClient, type SharedLaunchOptions } from './launch';
import { inheritedSandbox, settingsMatch } from './settings';
import { planImplementationMessageId, planProposalForItem, planProposalForTurn } from './plan';
import { CodexGuardianDenials, codexUsage, continueCodexTurn, supportsCodexContinuation } from '@hapi/protocol/codexManagement';
import { codexUsageSummary } from '@hapi/protocol/codexUsage';
import { sharedCodexRecap, sharedCodexSideQuestion } from './recap';

type RuntimeSettings = NonNullable<Parameters<ApiSessionClient['keepAlive']>[2]>;
export type RootHost = {
    directory: string; generation: string; endpoint: string; token?: string;
    settingsFor(threadId: string): Record<string, unknown> | undefined;
    create(method: 'thread/start' | 'thread/fork', params: Record<string, unknown>, parent?: SharedCodexRoot): Promise<SharedCodexRoot>;
    end(root: SharedCodexRoot, nativeArchive?: boolean): Promise<void>;
};
const SettingsSchema = z.object({
    permissionMode: z.enum(['default', 'read-only', 'autoReview', 'yolo']).optional(),
    model: z.string().min(1).optional(), modelReasoningEffort: z.string().nullable().optional(),
    collaborationMode: z.enum(['default', 'plan']).optional(),
    serviceTier: z.enum(['fast', 'standard']).nullable().optional(),
    personality: z.enum(['friendly', 'pragmatic', 'none']).optional()
});

/** One immutable HAPI identity + independent subscription for one root. */
export class SharedCodexRoot {
    readonly client: CodexAppServerClient;
    readonly session: ApiSessionClient;
    bridge!: HapiMcpBridge;
    threadId = '';
    private permissions!: SharedCodexPermissions;
    private asyncQuestions!: SharedCodexAsyncQuestions;
    private queue!: SharedCodexQueue;
    private projection!: SharedCodexProjection;
    private readonly children = new Map<string, SharedCodexProjection>();
    private readonly ancestry = new Map<string, string | null>();
    private heartbeat?: ReturnType<typeof setInterval>;
    private work: Promise<unknown> = Promise.resolve();
    private notifications = Promise.resolve();
    private currentTurn: string | undefined;
    private readonly guardianDenials = new CodexGuardianDenials();
    private recapController?: AbortController;
    private recapTask?: Promise<void>;
    private readonly sideQuestions = new SideQuestions();
    // Ephemeral observations only: dequeue/compaction never prove acceptance.
    private readonly dequeuedInputs = new Set<string>();
    private deliveryTurn?: string;
    private compactingTurn?: string;
    private publishedCompactionIds?: string;
    private latestTurn?: { id: string; status: string; planId?: string };
    private publishedPlanId: string | null | undefined;
    private submittingPlan = false;
    private steeringActive: boolean | undefined;
    private turnRevision = 0;
    private settingsRevision = 0;
    private goalRevision = 0;
    private goal: ThreadGoal | null | undefined;
    private goalUnavailable: string | null | undefined;
    private publishedGoalSignature?: string;
    private nameRevision = 0;
    private refreshing?: Promise<void>;
    private interrupted = false;
    private canContinue = false;
    private publishedInterruption: string | null | undefined;
    private closed = false;
    private stopping = false;
    private closing?: Promise<void>;
    private readonly controls = new Set<Promise<unknown>>();
    private reconnecting = false;
    private settings: RuntimeSettings = {};
    private settingsNative: Record<string, unknown> = {};
    private settingsNotification?: Record<string, unknown>;
    private readonly settingsListeners = new Set<() => void>();
    private ready!: () => void;
    private readonly bound = new Promise<void>(resolve => { this.ready = resolve; });

    constructor(readonly bootstrap: SessionBootstrapResult, private readonly host: RootHost) {
        this.session = bootstrap.session;
        this.client = new CodexAppServerClient({ endpoint: host.endpoint, token: host.token, cwd: bootstrap.workingDirectory });
        this.client.setNotificationHandler((method, params) => {
            this.guardianDenials.observe(this.threadId, method, params);
            if (method === 'serverRequest/resolved') {
                this.permissions?.resolved(string(record(params).threadId) ?? '', record(params).requestId); return;
            }
            if (method === 'thread/settings/updated' && record(params).threadId === this.threadId) this.acceptSettings(record(record(params).threadSettings));
            if (record(params).threadId === this.threadId) {
                if (method === 'thread/goal/updated') this.acceptGoal(record(params).goal);
                if (method === 'thread/goal/cleared') this.acceptGoal(null);
                if (method === 'thread/name/updated') this.nameRevision++;
                if (method === 'thread/queue/changed') this.queue?.invalidateSnapshot();
                if (method === 'turn/started') {
                    this.turnRevision++; this.currentTurn = string(record(record(params).turn).id); this.interrupted = false;
                    if (this.currentTurn) this.latestTurn = { id: this.currentTurn, status: 'inProgress' };
                    this.publishSteering();
                }
                if (method === 'turn/completed' && (!this.currentTurn || record(record(params).turn).id === this.currentTurn)) {
                    this.turnRevision++; this.currentTurn = undefined; this.interrupted = record(record(params).turn).status === 'interrupted';
                    if (this.interrupted) this.queue?.invalidateSnapshot();
                    if (record(record(params).turn).status === 'completed') this.session.updateMetadata(metadata => ({ ...metadata,
                        capabilities: { ...metadata.capabilities, conversationHistory: { ...metadata.capabilities?.conversationHistory,
                            forkLatestCompleted: true } } }));
                    this.publishSteering();
                }
                const p = record(params);
                if (method === 'item/completed' && this.latestTurn && this.latestTurn.id === p.turnId) {
                    const planId = planProposalForItem(this.threadId, this.latestTurn.id, p.item);
                    if (planId) { this.turnRevision++; this.latestTurn.planId = planId; }
                }
                if (method === 'turn/completed') {
                    const turn = record(p.turn);
                    const id = string(turn.id);
                    if (id && (!this.latestTurn || this.latestTurn.id === id)) {
                        this.latestTurn = { id, status: string(turn.status) ?? 'unknown',
                            planId: planProposalForTurn(this.threadId, turn) ?? this.latestTurn?.planId };
                    }
                }
                this.publishTurnActions();
            }
            const receivedAt = Date.now();
            const modelAtReceipt = record(params).threadId === this.threadId ? this.settings.model ?? undefined : undefined;
            this.notifications = this.notifications.then(() => this.notification(method, params, modelAtReceipt, receivedAt)).catch(error => {
                logger.debug('[Codex shared] projection', error);
            });
        });
        this.client.setTransportAbandonedHandler(() => { void this.reconnect(); });
        this.session.onUserMessage((message, localId) => {
            this.work = this.work.catch(() => {}).then(async () => {
                await this.bound;
                if (this.closed || this.stopping) return;
                const id = localId ?? randomUUID();
                const { text: body, attachments } = message.content;
                const annotated = attachments?.length ? codexAnnotatedRequest(body, formatAttachmentsForClaude(attachments)) : null;
                const text = annotated?.text ?? formatMessageWithAttachments(body, attachments);
                const resolved = text.trim().startsWith('/') ? await this.queue.command(id, () => this.command(text)) : text;
                if (resolved === null) { this.session.emitMessagesConsumed([id], { clearQueuedThinkingGrace: true }); return; }
                // Compute the batch key now: this.settings may have changed
                // while this message waited behind earlier queued work (e.g. a
                // settings-updating slash command) or while hydration
                // populated them. Capturing it at callback arrival would merge
                // across the configuration change.
                const batchKey = JSON.stringify({
                    ...this.settings,
                    fallbackModel: message.meta?.fallbackModel ?? null,
                    customSystemPrompt: message.meta?.customSystemPrompt ?? null,
                    appendSystemPrompt: message.meta?.appendSystemPrompt ?? null,
                    allowedTools: message.meta?.allowedTools ?? null,
                    disallowedTools: message.meta?.disallowedTools ?? null
                });
                const skillMessage = codexAnnotatedRequest(body)?.body ?? body;
                const skillName = /^\s*\$(\S+)/.exec(skillMessage)?.[1];
                let input = buildUserInputFromMessage(resolved);
                if (skillName) {
                    const cwd = this.bootstrap.workingDirectory;
                    const inventory = await this.client.listSkills({ cwds: [cwd] }).catch(error => {
                        logger.debug('[Codex shared] skills/list unavailable', error);
                        return undefined;
                    });
                    const skill = inventory?.data?.find(entry => entry.cwd === cwd)?.skills.find(entry => entry.enabled && entry.name === skillName);
                    if (skill) {
                        input = buildUserInputFromMessage(resolved, [skill]);
                        // An attachment prefix can move the skill token away from the beginning of the text.
                        if (!input.some(part => part.type === 'skill')) input.push({ type: 'skill', name: skill.name, path: skill.path });
                    }
                }
                await this.queue.enqueue(id, input, this.interrupted,
                    text.trim().startsWith('/') || message.meta?.isNativeQueuedMessage ? undefined : batchKey);
            }).catch(error => this.notice(`Message not confirmed: ${error instanceof Error ? error.message : error}. Inspect the queue before retrying.`));
        });
        this.session.onCancelQueuedMessage(async id => { await this.bound; return this.stopping ? 'indeterminate' : this.queue.cancel(id); });
        // Absence from history is NOT proof an uncertain mutation failed.
        this.session.onRetryQueuedMessage(async id => {
            await this.bound;
            if (this.stopping) return false;
            await this.refresh();
            return ['rejected', 'canceled', 'released'].includes(this.queue.state(id) ?? '');
        });
        this.session.onReconnect(() => {
            if (!this.threadId || this.closed || this.stopping) return;
            const wasActivated = Boolean(this.heartbeat);
            // An emitted socket packet is not a durable hub acknowledgement.
            // Replay final native history with stable IDs after every reconnect.
            // The native turn keeps running across a hub-only reconnect, so the
            // active generation ledger must survive it.
            this.projection?.resetAfterHubReconnect();
            this.steeringActive = undefined;
            this.queue.invalidateSnapshot();
            if (this.interrupted) this.publishTurnActions();
            this.publishedPlanId = undefined;
            this.publishedCompactionIds = undefined;
            this.publishedGoalSignature = undefined;
            void this.refresh().then(() => this.refreshChildren(false)).then(() => this.queue.replay())
                .then(() => {
                    // Hub restart loses its ephemeral readiness fence. Replay
                    // it only after native revalidation and completed activation.
                    if (wasActivated && this.heartbeat && !this.closed && !this.stopping && this.client.isInitialized()) this.session.emitSessionReady();
                })
                .catch(error => { logger.debug('[Codex shared] hub resync', error); });
        });
    }

    /** The host's approval hooks: a wait for the user is not generation time. */
    private readonly userWaitFor = (threadId: string): ((endedAt: number) => void) | undefined =>
        threadId === this.threadId ? this.projection?.beginUserWait(Date.now()) : undefined;

    /**
     * Seeds a thread this runtime just created (thread/start) to zero
     * cumulative usage so its first round's tok/s is measurable. Never call
     * for resumed or forked threads: their totals arrive through the
     * app-server's attach-time usage replay and already include inherited
     * history.
     */
    seedFreshUsage(): void {
        this.projection.seedFreshUsage();
    }

    async prepare(): Promise<void> {
        // Descendants share this bridge. The projection applies successful
        // root title calls so a child cannot rename the parent session.
        this.bridge = await buildHapiMcpBridge(this.session, { exportSessionEnv: false, emitTitleSummary: false,
            skillLookup: { workingDirectory: this.bootstrap.workingDirectory, flavor: 'codex' } });
        this.canContinue = supportsCodexContinuation((await initializeSharedClient(this.client))?.userAgent);
        this.asyncQuestions = new SharedCodexAsyncQuestions(this.session, (threadId, text, id) => this.submitQuestionAnswer(threadId, text, id),
            this.bootstrap.sessionInfo.agentState?.completedRequests);
        this.permissions = new SharedCodexPermissions(this.session, this.client, this.host.generation, reply => this.asyncQuestions.answer(reply), this.userWaitFor);
        this.client.setServerRequestHandler(request => { void this.receiveRequest(request); });
    }
    private async submitQuestionAnswer(threadId: string, text: string, clientUserMessageId: string): Promise<void> {
        if (this.closed || this.stopping) throw new Error('Codex execution is stopping');
        const operation = (async () => {
            const thread = threadId === this.threadId ? undefined : await this.readThread(threadId);
            const turnId = threadId === this.threadId ? this.currentTurn
                : string((Array.isArray(thread?.turns) ? thread.turns.map(record) : []).find(turn => turn.status === 'inProgress')?.id);
            const params = { threadId, clientUserMessageId, input: buildUserInputFromMessage(text) };
            await this.client.request(turnId ? 'turn/steer' : 'turn/start', { ...params, ...(turnId ? { expectedTurnId: turnId } : {}) });
        })();
        this.controls.add(operation);
        try { await operation; } finally { this.controls.delete(operation); }
    }
    private async projectHistory(projection: SharedCodexProjection, thread: unknown): Promise<void> {
        this.asyncQuestions.history(projection.threadId, thread);
        await projection.history(thread);
    }
    private async receiveRequest(request: { id: string | number; method: string; params: unknown }): Promise<void> {
        await this.bound;
        if (this.closed || this.stopping) return;
        const threadId = string(record(request.params).threadId);
        // App-server automatically subscribes every initialized connection to
        // newly created threads, including siblings. Never answer their calls.
        if (threadId && await this.ownsThread(threadId)) this.permissions.receive(request);
    }
    private async ownsThread(threadId: string): Promise<boolean> {
        const visited = new Set<string>();
        let candidate: string | null = threadId;
        while (candidate && !visited.has(candidate)) {
            if (candidate === this.threadId) return true;
            visited.add(candidate);
            if (!this.ancestry.has(candidate)) {
                try {
                    const thread = record(record(await this.client.request('thread/read', { threadId: candidate, includeTurns: false })).thread);
                    this.ancestry.set(candidate, string(thread.parentThreadId) ?? null);
                } catch { return false; }
            }
            candidate = this.ancestry.get(candidate) ?? null;
        }
        return false;
    }
    config(params: Record<string, unknown>): Record<string, unknown> {
        return { ...params, cwd: params.cwd ?? this.bootstrap.workingDirectory,
            developerInstructions: params.developerInstructions ?? getCodexSystemPrompt(), config: {
            ...record(params.config), 'mcp_servers.hapi': this.bridge.mcpServers.hapi,
            'shell_environment_policy.set.HAPI_SESSION_ID': this.session.sessionId
        } };
    }
    async bind(threadId: string, response: Record<string, unknown>, subscribe: boolean): Promise<void> {
        if (this.threadId && this.threadId !== threadId) throw new Error('Cannot retarget a shared HAPI session');
        this.threadId = threadId;
        this.queue = new SharedCodexQueue(this.client, threadId, join(this.host.directory, `${this.session.sessionId}.queue.json`),
            (ids, steered, invokedAt) => {
                this.session.emitMessagesConsumed(ids, { steered, ...(invokedAt !== undefined ? { invokedAt } : {}) });
                for (const id of ids) this.dequeuedInputs.delete(id);
                this.publishCompaction();
            }, ids => this.session.emitSteerIndeterminate(ids),
            (id, input) => this.session.syncNativeQueuedMessage(id, input === null ? null : inputText(input)),
            ids => this.session.setSteerDeliveryState(ids, 'queued'));
        await this.queue.load();
        this.projection = new SharedCodexProjection(this.session, threadId, (id, content, invokedAt) => this.queue.committed(id, content, invokedAt),
            undefined, async () => record(await this.client.request('thread/read', { threadId, includeTurns: false })).thread,
            (threadId, item) => this.asyncQuestions.observeItem(threadId, item));
        this.session.updateMetadata(metadata => ({ ...metadata, codexSessionId: threadId, capabilities: {
            ...metadata.capabilities, concurrentClients: true, terminal: true, sideQuestion: true,
            // In-place rewind needs a native + hub commit barrier. Do not
            // advertise a destructive operation we cannot make atomic yet.
            conversationHistory: { forkCurrent: true, forkAtMessage: true, forkLatestCompleted: false, rewindToMessage: false, forkPreview: true }
        } }));
        this.session.updateAgentState(state => ({ ...state, controlledByUser: false, startingMode: undefined, codexInterruptedTurnId: null, codexPlanProposalId: null, codexCompactionPendingMessageIds: [], requests: {},
            completedRequests: { ...state.completedRequests, ...Object.fromEntries(Object.entries(state.requests ?? {}).map(([id, request]) =>
                [id, { ...request, completedAt: Date.now(), status: 'canceled' as const }])) }
        }));
        const nameRevision = this.nameRevision;
        // 空会话的首次订阅保留完整响应，以兼容原生历史源文件的初始化。
        if (subscribe) {
            response = record(await this.client.request('thread/resume', { threadId }));
        }
        this.inheritNativeName(record(response.thread), nameRevision);
        this.acceptSettings(response); this.acceptSettings(this.host.settingsFor(threadId) ?? {});
        await this.captureLegacyTurns();
        await this.projectHistory(this.projection, response.thread);
        await this.refresh(); await this.refreshChildren(true);
    }
    /**
     * The pre-shared launcher stored its rows without stable replay ids, so
     * replaying those turns would insert them a second time (#2086). Record
     * once which turns already exist; the projection never replays them.
     */
    private async captureLegacyTurns(): Promise<void> {
        const legacy = this.session.getMetadata()?.codexLegacyTurns;
        if (!legacy || legacy[this.threadId]) return;
        const turnIds = async (id: string) => {
            const turns = (await this.readThread(id, true)).turns;
            return (Array.isArray(turns) ? turns : []).map(turn => string(record(turn).id)).filter(id => id !== undefined);
        };
        const captured: Record<string, string[]> = { [this.threadId]: await turnIds(this.threadId) };
        await this.discoverChildren();
        for (const id of this.children.keys()) {
            // Retry a transient failure. A child still unreadable keeps full stable-id replay:
            // it may duplicate its legacy rows once, but never hides its later turns.
            captured[id] = await withRetry(() => turnIds(id), { maxAttempts: 3, minDelay: 200 }).catch(error => {
                logger.warn('[Codex shared] legacy child history unreadable; it will be replayed in full', { id, error });
                return [];
            });
        }
        this.session.updateMetadata(metadata => ({ ...metadata, codexLegacyTurns: captured }));
        // Input opens after bind. A turn started before this is durable would be captured as stored on the next start.
        if (!await this.session.flushMetadata()) throw new Error('Cannot persist the legacy Codex history boundary');
    }
    async activate(options: SharedLaunchOptions = {}): Promise<void> {
        // Restored input cannot run before the cold-resume settings are applied.
        await this.initialSettings(options);
        if (this.stopping) throw new Error('Codex execution is stopping');
        this.registerControls(); this.ready();
        this.heartbeat = setInterval(() => this.alive(), SESSION_KEEP_ALIVE_INTERVAL_MS); this.alive(); this.session.emitSessionReady();
    }
    private publishSteering(): void {
        this.publishCompaction();
        const active = Boolean(this.currentTurn) && !this.stopping && !this.closed && !this.reconnecting && this.client.isInitialized();
        if (this.steeringActive === active) return;
        this.steeringActive = active;
        this.session.updateAgentState(state => ({ ...state, steeringActive: active }));
    }
    private publishCompaction(): void {
        const active = this.compactingTurn && this.compactingTurn === this.currentTurn
            && !this.closed && !this.stopping && !this.reconnecting && this.client.isInitialized();
        const ids = active ? [...this.dequeuedInputs].filter(id => this.queue?.state(id) === 'unknown').sort() : [];
        const key = JSON.stringify(ids);
        if (key === this.publishedCompactionIds) return;
        this.publishedCompactionIds = key;
        this.session.updateAgentState(state => ({ ...state, codexCompactionPendingMessageIds: ids }));
    }
    private alive(): void {
        this.publishSteering();
        this.publishTurnActions();
        if (!this.closed) this.session.keepAlive(Boolean(this.currentTurn), undefined, this.settings);
    }
    private availablePlanId(): string | null {
        if (this.currentTurn || this.latestTurn?.status !== 'completed' || this.settings.collaborationMode !== 'plan'
            || this.stopping || this.closed || this.reconnecting || this.submittingPlan || !this.client.isInitialized()) return null;
        const id = this.latestTurn.planId;
        // An uncertain/accepted submission must never become a fresh Execute button after reconnect.
        return id && !this.queue?.owns(planImplementationMessageId(id)) ? id : null;
    }
    private publishTurnActions(): void {
        const id = this.availablePlanId();
        const interruptedId = this.canContinue && this.interrupted && this.latestTurn?.status === 'interrupted' && this.queue?.confirmedEmpty
            && !this.currentTurn && !this.stopping && !this.closed && !this.reconnecting && this.client.isInitialized()
            ? this.latestTurn.id : null;
        if (id === this.publishedPlanId && interruptedId === this.publishedInterruption) return;
        this.publishedPlanId = id;
        this.publishedInterruption = interruptedId;
        this.session.updateAgentState(state => ({ ...state, codexPlanProposalId: id, codexInterruptedTurnId: interruptedId }));
    }
    acceptSettings(value: Record<string, unknown>): void {
        if (typeof value.model !== 'string') return;
        this.settingsRevision++;
        if ('collaborationMode' in value && 'sandboxPolicy' in value) this.settingsNotification = value;
        this.settingsNative = { ...this.settingsNative, ...value };
        const sandbox = record(value.sandboxPolicy ?? value.sandbox).type;
        this.settings = { ...this.settings, model: value.model,
            modelReasoningEffort: string(value.effort ?? value.reasoningEffort) ?? null,
            ...(sandbox ? { permissionMode: sandbox === 'dangerFullAccess' ? 'yolo' : sandbox === 'readOnly' ? 'read-only'
                : this.settingsNative.approvalsReviewer === 'auto_review' ? 'autoReview' : 'default' } : {}),
            ...('serviceTier' in value ? { serviceTier: value.serviceTier === 'priority' ? 'fast' : 'standard' } : {}),
            ...('collaborationMode' in value ? { collaborationMode: record(value.collaborationMode).mode === 'plan' ? 'plan' as const : 'default' as const } : {})
        };
        for (const listener of this.settingsListeners) listener();
        this.publishTurnActions();
    }
    private async notification(method: string, params: unknown, modelAtReceipt?: string, receivedAt = Date.now()): Promise<void> {
        // Native broadcasts can arrive while bind() is loading the local
        // ledger, before a projection exists. bind's full read reconciles them.
        if (!this.threadId || !this.projection || this.closed) return;
        const p = record(params);
        if (method === 'thread/started') {
            const thread = record(p.thread); const id = string(thread.id);
            if (id) this.ancestry.set(id, string(thread.parentThreadId) ?? null);
        }
        const eventThread = string(p.threadId) ?? string(record(p.thread).id);
        if (eventThread && eventThread !== this.threadId) {
            if (!await this.ownsThread(eventThread)) return;
            let projection = this.children.get(eventThread);
            if (!projection) {
                projection = new SharedCodexProjection(this.session, eventThread, async () => {}, this.threadId,
                    async () => record(await this.client.request('thread/read', { threadId: eventThread, includeTurns: false })).thread,
                    (threadId, item) => this.asyncQuestions.observeItem(threadId, item));
                this.children.set(eventThread, projection);
            }
            await projection.notification(method, params); return;
        }
        if (method === 'turn/completed') this.session.sendSessionEvent({ type: 'ready' });
        if (method === 'thread/name/updated' && (typeof p.threadName === 'string' || p.threadName === null)) {
            const name = p.threadName ?? undefined; this.session.updateMetadata(metadata => ({ ...metadata, name }));
        }
        if (method === 'thread/archived') { await this.host.end(this, false); return; }
        // Process these in notification order: queue removal can precede turn/started.
        // Older unknown input must not acquire a later turn's compaction status.
        if (method === 'turn/started') {
            const id = string(record(p.turn).id);
            if (this.deliveryTurn && this.deliveryTurn !== id) this.dequeuedInputs.clear();
            this.deliveryTurn = id;
            this.compactingTurn = undefined;
        }
        if (method === 'turn/completed' && record(p.turn).id === this.deliveryTurn) {
            this.dequeuedInputs.clear(); this.deliveryTurn = undefined; this.compactingTurn = undefined;
        }
        if (p.turnId === this.currentTurn && record(p.item).type === 'contextCompaction') {
            if (method === 'item/started') this.compactingTurn = string(p.turnId);
            if (method === 'item/completed') { this.compactingTurn = undefined; this.dequeuedInputs.clear(); }
        }
        if (method === 'thread/queue/changed') {
            for (const id of await this.queue.reconcile()) this.dequeuedInputs.add(id);
        }
        await this.projection.notification(method, params, modelAtReceipt, receivedAt);
        this.publishCompaction(); this.alive();
        if (method === 'turn/completed' && this.canContinue && this.interrupted) {
            await this.queue.snapshot();
            this.publishTurnActions();
        }
    }
    private lazyHistory(): boolean {
        if (!this.threadId) return false;
        const configured = (process.env.HAPI_CODEX_LAZY_HISTORY_IDS ?? '').trim();
        return configured === '*' || configured.split(',').some(id => id.trim() === this.threadId);
    }
    async readThread(threadId = this.threadId, fullHistory = false): Promise<Record<string, unknown>> {
        let thread = record(record(await this.client.request('thread/read', { threadId, includeTurns: false })).thread);
        if (thread.historyMode === 'paginated') {
            // 显式选择快速恢复时只回放最近一轮，原生上下文仍由 Codex 自己恢复。
            if (this.lazyHistory() && !fullHistory && threadId === this.threadId) {
                const page = record(await this.client.request('thread/turns/list', {
                    threadId, sortDirection: 'desc', itemsView: 'full', limit: 1
                }));
                if (!Array.isArray(page.data)) throw new Error('Invalid Codex history');
                thread.turns = [...page.data].reverse();
                return thread;
            }
            const turns: unknown[] = []; let cursor: string | undefined;
            do {
                const page = record(await this.client.request('thread/turns/list', { threadId, cursor, sortDirection: 'asc', itemsView: 'full' }));
                if (!Array.isArray(page.data)) throw new Error('Invalid Codex history');
                turns.push(...page.data); cursor = string(page.nextCursor);
            } while (cursor);
            thread.turns = turns;
        } else thread = record(record(await this.client.request('thread/read', { threadId, includeTurns: true })).thread);
        return thread;
    }
    refresh(): Promise<void> {
        return this.refreshing ??= this.refreshNow()
            .finally(() => { this.refreshing = undefined; });
    }
    private inheritNativeName(thread: Record<string, unknown>, revision: number): void {
        const name = (typeof thread.name === 'string' && thread.name.trim())
            || (typeof thread.preview === 'string' ? thread.preview.trim() : '');
        // Desktop uses the first-message preview when no explicit name exists.
        if (!name) return;
        this.session.updateMetadata(metadata => !metadata.titleLocked && revision === this.nameRevision && metadata.name !== name
            ? { ...metadata, name } : metadata);
    }
    private async refreshNow(): Promise<void> {
        if (!this.threadId || this.closed || !this.client.isInitialized()) return;
        const revision = this.turnRevision;
        const nameRevision = this.nameRevision;
        const thread = await this.readThread();
        this.inheritNativeName(thread, nameRevision);
        const turns = Array.isArray(thread.turns) ? thread.turns.map(record) : [];
        if (revision === this.turnRevision) {
            const last = turns.at(-1);
            // A historical inProgress row can survive a crash. Only the latest
            // turn and the current native runtime status can establish busy.
            const runtimeStatus = string(record(thread.status).type);
            this.currentTurn = (!runtimeStatus || runtimeStatus === 'active') && last?.status === 'inProgress'
                ? string(last.id) : undefined;
            this.interrupted = last?.status === 'interrupted';
            const id = string(last?.id);
            this.latestTurn = id && last ? { id, status: string(last.status) ?? 'unknown', planId: planProposalForTurn(this.threadId, last) } : undefined;
        }
        const canForkLatest = (turns.some(turn => turn.status === 'completed')
            || (this.lazyHistory() && this.session.getMetadata()?.capabilities?.conversationHistory?.forkLatestCompleted === true));
        // Starting a later turn does not invalidate completed-history evidence.
        // Only a stale demotion must defer to newer completion notifications.
        if ((canForkLatest || revision === this.turnRevision)
            && this.session.getMetadata()?.capabilities?.conversationHistory?.forkLatestCompleted !== canForkLatest) {
            this.session.updateMetadata(metadata => !canForkLatest && revision !== this.turnRevision ? metadata : ({
                ...metadata, capabilities: { ...metadata.capabilities,
                    conversationHistory: { ...metadata.capabilities?.conversationHistory, forkLatestCompleted: canForkLatest } }
            }));
        }
        await this.projectHistory(this.projection, thread); await this.queue.reconcile();
        await this.refreshGoal(); this.alive();
    }
    private async discoverChildren(): Promise<void> {
        let cursor: string | undefined;
        do {
            const page = record(await this.client.request('thread/list', { ancestorThreadId: this.threadId, cursor,
                sourceKinds: ['subAgent', 'subAgentReview', 'subAgentCompact', 'subAgentThreadSpawn', 'subAgentOther'] }));
            for (const value of Array.isArray(page.data) ? page.data : []) {
                const thread = record(value); const id = string(thread.id);
                if (id && id !== this.threadId) this.ancestry.set(id, string(thread.parentThreadId) ?? null);
                if (id && id !== this.threadId && await this.ownsThread(id) && !this.children.has(id)) {
                    this.children.set(id, new SharedCodexProjection(this.session, id, async () => {}, this.threadId, undefined,
                        (threadId, item) => this.asyncQuestions.observeItem(threadId, item)));
                }
            }
            cursor = string(page.nextCursor);
        } while (cursor);
    }
    private async refreshChildren(subscribe: boolean): Promise<void> {
        // 历史回放可省略，子代理发现与实时订阅仍需在重连后恢复。
        const replayHistory = !this.lazyHistory();
        await this.discoverChildren();
        const loaded = new Set<string>(); let cursor: string | undefined;
        if (subscribe && this.children.size) do {
            const page = record(await this.client.request('thread/loaded/list', { cursor }));
            for (const id of Array.isArray(page.data) ? page.data : []) if (typeof id === 'string') loaded.add(id);
            cursor = string(page.nextCursor);
        } while (cursor);
        for (const [id, projection] of this.children) {
            // Replaying a completed/unloaded child must not start its engine.
            try {
                if (subscribe && loaded.has(id)) {
                    await this.client.request('thread/resume', { threadId: id, excludeTurns: true });
                }
                if (replayHistory) {
                    projection.reset(); await this.projectHistory(projection, await this.readThread(id));
                }
            } catch (error) {
                logger.debug('[Codex shared] child history unavailable', { id, error });
            }
        }
    }
    nativeQueueDeleted(nativeId: string): Promise<void> { return this.queue.deleted(nativeId); }
    async nativeQueueMutation(method: string, params: unknown): Promise<unknown> {
        await this.bound;
        if (this.closed || this.stopping) throw new Error('Codex execution is stopping');
        return this.queue.nativeMutation(method, record(params));
    }
    replaySettings(): Array<{ method: string; params: unknown }> {
        return this.settingsNotification ? [{ method: 'thread/settings/updated', params: {
            threadId: this.threadId, threadSettings: this.settingsNotification
        } }] : [];
    }
    private async reconnect(): Promise<void> {
        if (this.closed || this.stopping || this.reconnecting || !this.threadId) return;
        this.reconnecting = true;
        this.queue.invalidateSnapshot();
        this.guardianDenials.clear();
        this.dequeuedInputs.clear(); this.deliveryTurn = undefined; this.compactingTurn = undefined;
        this.publishSteering(); this.publishTurnActions(); this.permissions.close();
        try {
            while (!this.closed && !this.stopping) {
                try {
                    this.canContinue = supportsCodexContinuation((await initializeSharedClient(this.client))?.userAgent);
                    if (this.stopping) return;
                    this.permissions = new SharedCodexPermissions(this.session, this.client, `${this.host.generation}:${randomUUID()}`, reply => this.asyncQuestions.answer(reply), this.userWaitFor);
                    this.client.setServerRequestHandler(request => { void this.receiveRequest(request); });
                    const settingsRevision = this.settingsRevision;
                    const response = record(await this.client.request('thread/resume', { threadId: this.threadId, excludeTurns: true }));
                    const observedSettings = this.settingsRevision !== settingsRevision;
                    this.acceptSettings(response);
                    if (!observedSettings) this.acceptSettings(this.host.settingsFor(this.threadId) ?? {});
                    this.projection.reset(); await this.refresh(); this.queue.replay(); await this.refreshChildren(true);
                    return;
                } catch (error) {
                    this.permissions.close();
                    logger.debug('[Codex shared] reconnect', error); await new Promise(resolve => setTimeout(resolve, 1_000));
                }
            }
        } finally { this.reconnecting = false; this.publishSteering(); this.publishTurnActions(); }
    }
    async applySettings(raw: unknown): Promise<{ applied: RuntimeSettings }> {
        const config = SettingsSchema.parse(raw);
        if (Object.keys(config).length === 0) return { applied: this.settings };
        if (typeof config.modelReasoningEffort === 'string') config.modelReasoningEffort = parseReasoningEffortValue(config.modelReasoningEffort);
        if (config.modelReasoningEffort === null) {
            // Native public null means "leave effort alone", not reset. Resolve
            // the selected model's real default instead of publishing a false reset.
            let cursor: string | undefined;
            do {
                const page = await this.client.listModels({ cursor, includeHidden: true });
                const model = page.data?.find(model => (model.model ?? model.id) === (config.model ?? this.settingsNative.model));
                if (model?.defaultReasoningEffort) { config.modelReasoningEffort = model.defaultReasoningEffort; break; }
                cursor = page.nextCursor ?? undefined;
            } while (cursor);
            if (config.modelReasoningEffort === null) throw new Error('Codex did not report a default reasoning effort; choose an explicit effort');
        }
        const revision = this.settingsRevision;
        const permission = config.permissionMode && resolveCodexPermissionModeConfig(config.permissionMode);
        const params = { threadId: this.threadId,
            ...(config.model ? { model: config.model } : {}),
            ...(config.personality ? { personality: config.personality } : {}),
            ...(config.modelReasoningEffort !== undefined ? { effort: config.modelReasoningEffort } : {}),
            ...(config.serviceTier !== undefined ? { serviceTier: config.serviceTier === 'fast' ? 'priority' : null } : {}),
            ...(permission ? { approvalPolicy: permission.approvalPolicy, sandboxPolicy: permission.sandboxPolicy,
                approvalsReviewer: config.permissionMode === 'autoReview' ? 'auto_review' : 'user' } : {}),
            ...(config.collaborationMode ? { collaborationMode: { mode: config.collaborationMode, settings: {
                model: config.model ?? this.settings.model, reasoning_effort: config.modelReasoningEffort ?? this.settings.modelReasoningEffort,
                developer_instructions: null
            } } } : {})
        };
        let changed!: () => void;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const accepted = new Promise<void>((resolve, reject) => {
            changed = () => { if (this.settingsRevision > revision && settingsMatch(this.settingsNative, params)) resolve(); };
            this.settingsListeners.add(changed);
            timer = setTimeout(() => reject(new Error('Native settings update is not confirmed; reconnect before retrying')), 15_000);
        });
        void accepted.catch(() => {});
        try {
            await this.client.request('thread/settings/update', params);
            // The RPC only acknowledges queueing the settings operation. The
            // native notification, not our submitted candidate, establishes state.
            await accepted; this.alive(); return { applied: this.settings };
        } finally { clearTimeout(timer); this.settingsListeners.delete(changed); }
    }
    async initialSettings(options: SharedLaunchOptions): Promise<void> {
        const mode = options.collaborationMode;
        const nativeMode = record(this.settingsNative.collaborationMode).mode;
        // Codex may acknowledge a no-op without broadcasting a settings update.
        if (mode && mode !== nativeMode) await this.applySettings({ collaborationMode: mode });
    }
    private async implementPlan(planId: string): Promise<ImplementCodexPlanResult> {
        const unavailable = (): ImplementCodexPlanResult => ({ ok: false, code: 'unavailable', error: 'Codex is disconnected or stopping. Reconnect before implementing the plan.' });
        const stale = (): ImplementCodexPlanResult => ({ ok: false, code: 'stale_plan', error: 'This plan is no longer actionable. Refresh the conversation.' });
        const localId = planImplementationMessageId(planId);
        if (this.closed || this.stopping || this.reconnecting || !this.client.isInitialized()) return unavailable();
        try {
            // A reconnect snapshot may have started before this action arrived.
            await this.refreshing;
            await this.refresh();
            const prior = this.queue.state(localId);
            if (prior === 'queued' || prior === 'consumed') return { ok: true };
            if (prior) return { ok: false, code: 'indeterminate', error: 'This implementation was already submitted. Check the queue and conversation before sending again.' };
            const before = await this.queue.list();
            if (this.availablePlanId() !== planId || before.length) return stale();
            const revision = this.turnRevision;
            this.submittingPlan = true; this.publishTurnActions();
            await this.applySettings({ collaborationMode: 'default' });
            const queued = await this.queue.list();
            if (this.closed || this.stopping || this.reconnecting || !this.client.isInitialized()) return unavailable();
            if (this.turnRevision !== revision || this.currentTurn || this.latestTurn?.planId !== planId
                || this.settings.collaborationMode !== 'default' || queued.length) return stale();
            await this.queue.enqueue(localId, buildUserInputFromMessage('Implement the plan.'));
            return { ok: true };
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            return { ok: false, code: isIndeterminateError(error) || this.queue.state(localId) === 'unknown' ? 'indeterminate' : 'failed',
                error: `Plan implementation was not confirmed: ${detail}. Check the mode, queue and conversation before retrying.` };
        } finally { this.submittingPlan = false; this.publishTurnActions(); }
    }
    private registerControls(): void {
        const rpc = { registerHandler: (method: string, handler: (raw: unknown) => Promise<unknown>) => {
            this.session.rpcHandlerManager.registerHandler(method, async (raw: unknown) => {
                if (this.stopping) throw new Error('Codex execution is stopping; resume when inactive');
                const pending = handler(raw); this.controls.add(pending);
                try { return await pending; } finally { this.controls.delete(pending); }
            });
        } };
        rpc.registerHandler(RPC_METHODS.ListCodexModels, async raw => {
            const models = []; let cursor: string | undefined;
            do {
                const response = await this.client.listModels({ includeHidden: record(raw).includeHidden === true, cursor });
                models.push(...(response.data ?? []).map(normalizeCodexModel).filter(model => model !== null)); cursor = response.nextCursor ?? undefined;
            } while (cursor);
            return { success: true, models };
        });
        rpc.registerHandler(RPC_METHODS.Switch, async () => { throw new Error('control_mode_not_applicable'); });
        rpc.registerHandler(RPC_METHODS.HandoffLocal, async () => { throw new Error('control_mode_not_applicable'); });
        rpc.registerHandler(RPC_METHODS.Abort, async () => {
            const turnId = this.currentTurn;
            if (turnId) await this.client.request('turn/interrupt', { threadId: this.threadId, turnId });
        });
        rpc.registerHandler(RPC_METHODS.KillSession, async () => { await this.host.end(this); return { success: true }; });
        // #1911 C2 / AC6: Codex owns KillSession here and never calls
        // registerKillSessionHandler — still must EXIT on hub-archived metadata
        // (KillSession unreachable / map-miss). Latch covers bootstrap write
        // before bind/activate registers controls; B2 refuses tree-kill of the
        // shared wrapper so this subscribe is load-bearing.
        const exitFromHubArchive = () => {
            void this.host.end(this).catch(error => logger.debug('[CODEX] hub-archived end failed:', error));
        };
        if (this.session.hubArchived) {
            exitFromHubArchive();
        }
        this.session.on('hub-archived', exitFromHubArchive);
        rpc.registerHandler(RPC_METHODS.SetSessionConfig, raw => this.applySettings(raw));
        rpc.registerHandler(RPC_METHODS.SideQuestion, raw => {
            const request = SideQuestionRequestSchema.parse(raw);
            return this.sideQuestions.ask(this.threadId, request, signal => sharedCodexSideQuestion({
                endpoint: this.host.endpoint, token: this.host.token, cwd: this.bootstrap.workingDirectory,
                threadId: this.threadId, settings: this.settingsNative, signal,
            }, request.question));
        });
        rpc.registerHandler(RPC_METHODS.CancelSideQuestion, async raw => {
            const { clientId } = SideQuestionCancelRequestSchema.parse(raw);
            return this.sideQuestions.cancel(this.threadId, clientId);
        });
        rpc.registerHandler(RPC_METHODS.CodexGoalControl, raw => {
            const request = CodexGoalControlRequestSchema.parse(raw);
            const work = this.work.catch(() => {}).then(() => this.goalControl(request));
            this.work = work;
            return work;
        });
        rpc.registerHandler(RPC_METHODS.ContinueCodexTurn, raw => {
            const { turnId } = z.object({ turnId: z.string().min(1) }).parse(raw);
            const revision = this.turnRevision;
            const stillValid = () => !this.stopping && !this.reconnecting && this.publishedInterruption === turnId
                && this.turnRevision === revision && this.queue.confirmedEmpty;
            const work = this.work.catch(() => {}).then(async () => {
                if (!stillValid()) return false;
                return continueCodexTurn((method, params) => this.client.request(method, params), this.threadId, turnId, stillValid);
            });
            this.work = work;
            return work;
        });
        rpc.registerHandler(RPC_METHODS.ImplementCodexPlan, raw => {
            const { planId } = ImplementCodexPlanRequestSchema.parse(raw);
            const work = this.work.catch(() => {}).then(() => this.implementPlan(planId));
            this.work = work;
            return work;
        });
        rpc.registerHandler(RPC_METHODS.SteerQueuedMessage, async raw => {
            const { localId } = z.object({ localId: z.string().min(1) }).parse(raw);
            const expectedTurnId = this.currentTurn;
            if (!expectedTurnId) return { steered: false, error: 'No active turn' };
            return this.queue.steer(localId, expectedTurnId);
        });
        rpc.registerHandler(RPC_METHODS.ClearConversation, async () => {
            const child = await this.newConversation(); return { sessionId: child.session.sessionId };
        });
        rpc.registerHandler(RPC_METHODS.ForkConversation, async raw => {
            const { messageLocalId, latestCompleted, lastTurnId } = z.object({ messageLocalId: z.string().optional(), latestCompleted: z.boolean().optional(),
                lastTurnId: z.string().optional() })
                .refine(value => !(value.messageLocalId && value.latestCompleted))
                .refine(value => !(value.messageLocalId && value.lastTurnId)).parse(raw);
            if (latestCompleted || lastTurnId) {
                const thread = await this.readThread(this.threadId, true);
                const turns = (Array.isArray(thread.turns) ? thread.turns : []).map(record);
                // An explicit inclusive native cutoff remains fixed even if the source advances.
                // Shared children hydrate directly from native fork history, never a moving Hub tail.
                const cutoff = lastTurnId ? this.verifyPinnedTurn(turns, lastTurnId) : latestCompletedForkCutoff(turns);
                const child = await this.host.create('thread/fork', { ...this.freshParams(), threadId: this.threadId,
                    lastTurnId: cutoff }, this);
                try {
                    const expected = turns.slice(0, turns.findIndex(turn => turn.id === cutoff) + 1).map(turn => string(turn.id));
                    const inherited = await child.readThread(child.threadId, true);
                    const actual = (Array.isArray(inherited.turns) ? inherited.turns : []).map(value => string(record(value).id));
                    if (actual.length !== expected.length || actual.some((id, index) => id !== expected[index])) {
                        throw new Error('Native fork history does not match the completed-turn cutoff');
                    }
                    await child.initialSettings({ collaborationMode: this.settings.collaborationMode });
                    return { nativeSessionId: child.threadId, sessionId: child.session.sessionId, completedTurnId: cutoff };
                } catch (error) {
                    await this.host.end(child).catch(cleanup => logger.debug('[Codex shared] invalid fork cleanup failed', cleanup));
                    throw error;
                }
            }
            if (this.currentTurn && !messageLocalId) throw new Error('Session is busy');
            const beforeTurnId = messageLocalId ? this.projection.turnFor(messageLocalId) : undefined;
            if (messageLocalId && !beforeTurnId) throw new Error('No native history point for this message');
            if (messageLocalId) {
                const thread = await this.assertBoundary(messageLocalId, beforeTurnId!);
                const turns = (Array.isArray(thread.turns) ? thread.turns : []).map(record);
                const index = turns.findIndex(turn => turn.id === beforeTurnId);
                if (index < 0 || turns.slice(0, index + 1).some(turn =>
                    !['completed', 'interrupted', 'failed'].includes(string(turn.status) ?? ''))) {
                    throw new Error('Historical fork requires a completed turn and history prefix');
                }
            }
            const child = await this.host.create('thread/fork', { ...this.freshParams(), threadId: this.threadId,
                ...(beforeTurnId ? { beforeTurnId } : {}) }, this);
            await child.initialSettings({ collaborationMode: this.settings.collaborationMode });
            return { nativeSessionId: child.threadId, sessionId: child.session.sessionId };
        });
        rpc.registerHandler(RPC_METHODS.RewindConversation, async () => {
            throw new Error('In-place rewind is not supported for concurrent Codex clients; fork at the message instead');
        });
        rpc.registerHandler(RPC_METHODS.PreviewForkBoundary, async raw => {
            const { mode, messageLocalId } = z.object({ mode: z.enum(['current', 'message', 'latestCompleted']),
                messageLocalId: z.string().optional() })
                .refine(value => (value.mode === 'message') === Boolean(value.messageLocalId)).parse(raw);
            if (mode === 'latestCompleted' || (mode === 'current' && this.currentTurn)) {
                const thread = await this.readThread(this.threadId, true);
                const turns = (Array.isArray(thread.turns) ? thread.turns : []).map(record);
                // A plain current fork cannot run mid-turn: the honest answer is
                // the last completed turn, which is also what a pinned fork uses.
                const cutoff = latestCompletedForkCutoff(turns);
                const index = turns.findIndex(turn => turn.id === cutoff);
                return { nativeTurnId: cutoff, ...this.firstExcludedUserLocalId(turns, index + 1) };
            }
            if (mode === 'current') {
                const thread = await this.readThread(this.threadId, true);
                const turns = (Array.isArray(thread.turns) ? thread.turns : []).map(record);
                if (!turns.length) return {};
                // Confirm pins this turn and re-verifies its prefix, so offer
                // the pin only when the confirm would accept it; a non-terminal
                // prefix would otherwise preview a 200 that confirm always
                // rejects. Without a valid pin both sides fall back to the
                // unpinned whole-history cut the preview already showed.
                const pinned = string(turns.at(-1)?.id);
                if (!pinned) return {};
                try {
                    this.verifyPinnedTurn(turns, pinned);
                } catch {
                    return {};
                }
                return { nativeTurnId: pinned };
            }
            const beforeTurnId = this.projection.turnFor(messageLocalId!);
            if (!beforeTurnId) throw new Error('No native history point for this message');
            // Mirror ForkConversation's admission rule on the assertBoundary
            // snapshot: a historical cut may not run through an unfinished
            // turn, so the preview refuses exactly what the confirm would.
            const boundaryThread = await this.assertBoundary(messageLocalId!, beforeTurnId);
            const boundaryTurns = (Array.isArray(boundaryThread.turns) ? boundaryThread.turns : []).map(record);
            const index = boundaryTurns.findIndex(turn => turn.id === beforeTurnId);
            if (index < 0) throw new Error('No native history point for this message');
            if (boundaryTurns.slice(0, index + 1).some(turn =>
                !['completed', 'interrupted', 'failed'].includes(string(turn.status) ?? ''))) {
                throw new Error('Historical fork requires a completed turn and history prefix');
            }
            const previous = index > 0 ? string(boundaryTurns[index - 1]?.id) : undefined;
            return { ...(previous ? { nativeTurnId: previous } : {}), cutBeforeLocalId: messageLocalId };
        });
    }
    /** Re-validate a preview-pinned turn before forking through it. */
    private verifyPinnedTurn(turns: Record<string, unknown>[], pinnedTurnId: string): string {
        const index = turns.findIndex(turn => turn.id === pinnedTurnId);
        if (index < 0) throw new Error('The pinned fork turn is no longer part of the native history');
        if (turns.slice(0, index + 1).some(turn => !['completed', 'interrupted', 'failed'].includes(string(turn.status) ?? ''))) {
            throw new Error('The pinned fork turn no longer has a completed native history prefix');
        }
        return pinnedTurnId;
    }
    /** First hub localId at/after `startIndex`, the excluded side of the cut. */
    private firstExcludedUserLocalId(turns: Record<string, unknown>[], startIndex: number): { cutBeforeLocalId?: string } {
        for (const turn of turns.slice(Math.max(startIndex, 0))) {
            const items = Array.isArray(turn.items) ? turn.items.map(record) : [];
            const first = items.find(item => item.type === 'userMessage');
            // Empty-text user messages never reach the hub transcript
            // (projection.ts), so naming one as the cut would make the hub
            // resolve a boundary row that does not exist.
            if (!first || !userMessageDisplayText(first)) continue;
            const id = string(first.clientId ?? first.clientUserMessageId) ?? (first.id ? `codex:${this.threadId}:user:${string(first.id)}` : undefined);
            // A batch submission's native client id is a synthetic
            // hapi-batch-* alias while the hub rows are keyed by the original
            // member ids, so resolve the same accepted boundary assertBoundary
            // does. An unproven batch version cannot name a hub row: fall back
            // to the caller's missing-cut behavior instead of the alias.
            const boundaryId = id ? this.queue.originalBoundaryId(id, first.content) : undefined;
            if (boundaryId) return { cutBeforeLocalId: boundaryId };
            return {};
        }
        return {};
    }
    private async assertBoundary(localId: string, turnId: string): Promise<Record<string, unknown>> {
        const thread = await this.readThread(this.threadId, true);
        const turn = (Array.isArray(thread.turns) ? thread.turns.map(record) : []).find(turn => turn.id === turnId);
        const first = (Array.isArray(turn?.items) ? turn.items.map(record) : []).find(item => item.type === 'userMessage');
        const firstId = string(first?.clientId ?? first?.clientUserMessageId) ?? (first?.id ? `codex:${this.threadId}:user:${first.id}` : undefined);
        const boundaryId = firstId ? this.queue.originalBoundaryId(firstId, first?.content) : undefined;
        if (boundaryId !== localId) throw new Error('Cannot cut inside a steered native turn. Select its first message.');
        return thread;
    }
    freshParams(): Record<string, unknown> {
        const sandbox = inheritedSandbox(this.settingsNative);
        return { ...sandbox, cwd: this.settingsNative.cwd ?? this.bootstrap.workingDirectory, model: this.settingsNative.model, modelProvider: this.settingsNative.modelProvider,
            approvalPolicy: this.settingsNative.approvalPolicy, serviceTier: this.settingsNative.serviceTier,
            approvalsReviewer: this.settingsNative.approvalsReviewer, personality: this.settingsNative.personality,
            developerInstructions: getCodexSystemPrompt(),
            config: { ...record(sandbox.config), model_reasoning_effort: this.settings.modelReasoningEffort ?? undefined } };
    }
    private notice(message: string): void { this.session.sendSessionEvent({ type: 'message', message }); }
    private acceptGoal(value: unknown, advanceRevision = true): void {
        const goal = value === null ? null : ThreadGoalSchema.parse(value);
        if (goal && goal.threadId !== this.threadId) throw new Error('Goal belongs to another Codex thread');
        if (advanceRevision) this.goalRevision++;
        this.goal = goal;
        this.goalUnavailable = null;
        this.publishGoal();
    }
    private publishGoal(): void {
        const goal = this.goal;
        const unavailable = this.goalUnavailable;
        if (goal === undefined && unavailable === undefined) return;
        const signature = JSON.stringify([goal, unavailable]);
        if (signature === this.publishedGoalSignature) return;
        this.publishedGoalSignature = signature;
        this.session.updateAgentState(state => ({ ...state,
            ...(goal !== undefined ? { codexGoal: goal } : {}), codexGoalUnavailable: unavailable }));
    }
    private async refreshGoal(): Promise<void> {
        const revision = this.goalRevision;
        try {
            const response = record(await this.client.request('thread/goal/get', { threadId: this.threadId }));
            if (revision === this.goalRevision) this.acceptGoal(response.goal ?? null, false);
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            if (revision === this.goalRevision && /goals feature is disabled|unsupported|not supported|method not found|unknown method/i.test(detail)) {
                this.goalRevision++;
                this.goalUnavailable = detail;
                this.publishGoal();
            }
            logger.debug('[Codex shared] goal snapshot unavailable', error);
        }
    }
    private async goalControl(command: CodexGoalControlRequest): Promise<CodexGoalControlResult> {
        if (this.closed || this.stopping || this.reconnecting || !this.client.isInitialized()) throw new Error('Codex is disconnected or stopping');
        // Invalidate reads that began before this control. A background read
        // during it cannot supersede the control's authoritative reply.
        let revision = ++this.goalRevision;
        const params = { threadId: this.threadId };
        if (command.action === 'edit' || command.action === 'set') {
            const current = record(record(await this.client.request('thread/goal/get', params)).goal);
            if (command.action === 'edit' && current.objective !== command.expectedObjective) {
                throw new Error('The goal changed elsewhere. Reopen the editor before saving.');
            }
            if (command.action === 'set' && current.status === 'complete') {
                // A completed goal must be cleared before the native API can accept a new objective.
                if (revision !== this.goalRevision) throw new Error('The goal changed elsewhere. Retry setting it.');
                const cleared = record(await this.client.request('thread/goal/clear', { ...params, origin: 'user' }));
                if (cleared.cleared !== true) throw new Error('Codex did not confirm that the completed goal was cleared.');
                revision = ++this.goalRevision;
            }
        }
        const response = record(command.action === 'show' ? await this.client.request('thread/goal/get', params)
            : command.action === 'clear' ? await this.client.request('thread/goal/clear', { ...params, origin: 'user' })
            : await this.client.request('thread/goal/set', { ...params, origin: 'user',
                ...(command.action === 'edit' ? { objective: command.objective }
                    : command.action === 'set' ? { objective: command.objective, status: 'active' } : { status: command.action === 'pause' ? 'paused' : 'active' }) }));
        if (command.action === 'clear') {
            // A false clear is not an acknowledgement that the goal is absent.
            if (response.cleared === true && revision === this.goalRevision) this.acceptGoal(null);
            else if (response.cleared !== true) await this.refreshGoal();
            return { goal: this.goal ?? null, cleared: response.cleared === true };
        }
        if (revision === this.goalRevision) this.acceptGoal(command.action === 'show' ? response.goal ?? null : ThreadGoalSchema.parse(response.goal));
        return { goal: this.goal ?? null };
    }
    private async newConversation(): Promise<SharedCodexRoot> {
        const child = await this.host.create('thread/start', this.freshParams());
        await child.initialSettings({ collaborationMode: this.settings.collaborationMode }); return child;
    }
    private async command(text: string): Promise<string | null> {
        const command = text.trim();
        if (command === '/clear' || command === '/new') {
            const child = await this.newConversation(); this.notice(`New conversation: /sessions/${child.session.sessionId}`); return null;
        }
        if (command === '/exit') { this.notice('/exit closes a native terminal, not this Web view. Use End session to archive this conversation.'); return null; }
        if (command === '/recap cancel') {
            if (this.recapController) this.recapController.abort();
            else this.notice('No recap is currently being generated.');
            return null;
        }
        if (!command.startsWith('/')) return text;
        const slash = resolveCodexSlashCommand(text, { commands: await listSlashCommands('codex', this.bootstrap.workingDirectory),
            permissionMode: this.settings.permissionMode === 'yolo' || this.settings.permissionMode === 'read-only' || this.settings.permissionMode === 'autoReview' ? this.settings.permissionMode : 'default',
            collaborationMode: this.settings.collaborationMode ?? 'default', model: this.settings.model ?? undefined,
            modelReasoningEffort: parseReasoningEffortValue(this.settings.modelReasoningEffort), serviceTier: this.settings.serviceTier });
        if (slash.kind === 'passthrough') return text;
        if (slash.kind === 'management') {
            const request = (method: string, params: Record<string, unknown>) => this.client.request(method, params);
            if (slash.command.command === 'compact') {
                if (this.currentTurn) throw new Error('Wait for the current turn to finish before compacting');
                await this.client.request('thread/compact/start', { threadId: this.threadId });
                this.notice('Native compaction request accepted. Completion will be reported by Codex.');
            } else if (slash.command.command === 'recap') {
                if (this.currentTurn) throw new Error('Wait for the current turn to finish before generating a recap');
                if (this.recapController) { this.notice('A recap is already being generated.'); return null; }
                const controller = new AbortController();
                this.recapController = controller;
                // The command is consumed immediately; model generation must not hold the input queue.
                const pending: Promise<void> = sharedCodexRecap({ endpoint: this.host.endpoint, token: this.host.token,
                    cwd: this.bootstrap.workingDirectory, threadId: this.threadId, settings: this.settingsNative,
                    signal: controller.signal }).then(text => { if (!this.closed) this.notice(controller.signal.aborted ? 'Recap was canceled.' : text); }, error => {
                        if (!this.closed) this.notice(controller.signal.aborted ? 'Recap was canceled.' : error instanceof Error ? error.message : String(error));
                    }).finally(() => {
                        this.controls.delete(pending);
                        this.recapController = undefined;
                        this.recapTask = undefined;
                    });
                this.recapTask = pending;
                this.controls.add(pending);
            } else if (slash.command.command === 'usage') {
                const { snapshot } = await codexUsage(request, this.threadId);
                this.session.sendSessionEvent({ type: 'message', message: codexUsageSummary(snapshot), codexUsage: snapshot });
            } else if (slash.command.action === 'show') {
                const denial = this.guardianDenials.show();
                this.notice(denial
                    ? `Automatic review denied this action:\n${JSON.stringify(denial.action, null, 2)}\n${denial.rationale ?? ''}\nTo retry this exact action once, send /approve ${denial.reviewId}`
                    : 'No verified recent automatic-review denial is available.');
            } else {
                if (this.settingsNative.approvalsReviewer !== 'auto_review') throw new Error('Automatic review must be active to retry a denied action');
                const event = this.guardianDenials.claim(slash.command.reviewId);
                if (!event) throw new Error('This denial is no longer available for a one-time retry');
                try {
                    await request('thread/approveGuardianDeniedAction', { threadId: this.threadId, event });
                } catch (error) {
                    throw new Error(`Native retry was not confirmed; check the conversation before another attempt: ${error instanceof Error ? error.message : String(error)}`);
                }
                this.notice('Codex accepted one retry of the selected denied action under the current session policy.');
            }
            return null;
        }
        if (slash.kind === 'goal') {
            await this.goalControl(slash.action === 'set' ? { action: 'set', objective: slash.objective! } : { action: slash.action });
            return null;
        }
        if (slash.updates?.proactiveMultiAgent !== undefined) throw new Error('This Codex version uses Ultra reasoning effort instead of a multi-agent toggle');
        if (slash.updates?.model === null) throw new Error('Choose an explicit model in a shared thread');
        if (slash.updates) await this.applySettings(slash.updates);
        if (slash.message) this.notice(slash.message);
        return slash.kind === 'replace' ? slash.text : null;
    }
    stopAccepting(): void {
        this.stopping = true; this.ready();
        this.sideQuestions.dispose();
        this.recapController?.abort();
        this.guardianDenials.clear();
        this.publishSteering();
        this.publishTurnActions();
        this.session.onReconnect(null); this.client.setTransportAbandonedHandler(null);
    }
    async suspend(): Promise<void> {
        this.stopAccepting();
        await this.work.catch(() => {}); await Promise.allSettled([...this.controls]);
        await this.queue?.suspend();
        // Capture any dequeue/turn that won the race with native deletion.
        if (this.threadId && this.client.isInitialized()) await this.refresh();
    }
    close(archived: boolean): Promise<void> {
        return this.closing ??= (async () => {
            this.stopAccepting(); this.closed = true; clearInterval(this.heartbeat);
            this.permissions?.close(); this.asyncQuestions?.close();
            await this.recapTask;
            await this.client.disconnect();
            await this.notifications; await this.queue?.flush(); this.bridge?.server.stop();
            if (archived) this.session.updateMetadata(metadata => ({ ...metadata, lifecycleState: 'archived', lifecycleStateSince: Date.now() }));
            // Inactive is resumable; uploads referenced by pending input must survive.
            this.session.sendSessionDeath(undefined, { preserveUploads: !archived });
            await this.session.flush(); this.session.close();
        })();
    }
}

/** Resolve an inclusive immutable prefix from authoritative native history. */
export function latestCompletedForkCutoff(turns: Record<string, unknown>[]): string {
    const ids = turns.map(turn => string(turn.id));
    if (ids.some(id => !id) || new Set(ids).size !== ids.length) throw new Error('Native turn history is ambiguous');
    let completed: string | undefined;
    for (const turn of turns) {
        if (turn.status === 'inProgress' || turn.status === 'in_progress') break;
        if (!['completed', 'interrupted', 'failed'].includes(string(turn.status) ?? '')) throw new Error('Native history prefix is not complete');
        if (turn.status === 'completed') completed = string(turn.id);
    }
    if (!completed) throw new Error('No completed turn is available to fork');
    return completed;
}
