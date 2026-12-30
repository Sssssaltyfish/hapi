import { posix, win32 } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { settingsMatch as nativeModeSettingsMatch } from '@hapi/protocol/nativeSettings.server'
import type { CodexThreadCommand, NativeCommandResult } from '@hapi/protocol/codexThreadCommands'
import { splitCodexInputContext } from '@hapi/protocol/codexInputContext'
import { continueCodexTurn, supportsCodexContinuation, CodexGuardianDenials, codexRecap, codexSideQuestion, codexTitle, type CodexStructuredRequestTransport } from '@hapi/protocol/codexManagement'
import { SideQuestions, type SideQuestionRequest } from '@hapi/protocol/sideQuestion'
import { messageInput, mentionSuggestions } from './mentions'
import { NATIVE_REQUEST_LIMIT, NativeConnection, NativeRpcError, record, text, type NativeEvent, type NativeRecord, type NativeReplyResult } from './transport'
import { NativeLiveText } from './liveText'
import { listDaemonProjects, projectMemberships } from './projects'
import { DesktopWorkspaceLookup, type DesktopWorkspaceState } from './desktopWorkspaces'
import { daemonDesktopState, mountedDesktopState } from './desktopState'
import { NativeCatalogEvents, type NativeCatalogObserver } from './catalogEvents'
import { nativeOutlinePage } from '../sync/conversationOutline'
import { nativeTurnContext } from './turnContext'
import { nativeItemLookup } from './itemLookup'
import { discoverThreadCommands, executeThreadCommand, NativeThreadCommandError } from './threadCommands'
import {
    createWorkspaceIdentityReader,
    desktopProjects,
    desktopExcludesThread,
    desktopHidesThread,
    desktopThreadSelection,
    needsDesktopIdentity,
    type DesktopProject,
    type WorkspaceIdentity,
} from './desktopSelection'

export type NativeConfig = {
    endpoint?: string
    namespace?: string
    token?: string
    desktopStatePath?: string
    desktopStateEndpointId?: string
    desktopHostId?: string
}
export function nativeConfig(): NativeConfig {
    return {
        endpoint: process.env.HAPI_CODEX_NATIVE_SOCKET?.trim(),
        namespace: process.env.HAPI_CODEX_NATIVE_NAMESPACE,
        token: process.env.HAPI_CODEX_NATIVE_TOKEN,
        desktopStatePath: process.env.HAPI_CODEX_NATIVE_DESKTOP_STATE,
        desktopStateEndpointId: process.env.HAPI_CODEX_NATIVE_DESKTOP_STATE_ENDPOINT_ID,
        desktopHostId: process.env.HAPI_CODEX_NATIVE_DESKTOP_HOST_ID,
    }
}
type Subscription = {
    client: NativeConnection
    live: NativeLiveText
    users: number
    timer?: ReturnType<typeof setTimeout>
    attached: Promise<unknown>
    creating?: boolean
    empty?: boolean
    snapshot?: NativeRecord
    denials?: CodexGuardianDenials
    autoTitle?: { run?: AbortController }
    autoTitleWrite?: Promise<unknown>
}
type Reader = {
    client: NativeConnection
    active: number
    idle?: ReturnType<typeof setTimeout>
}
// Only independent reads that never attach a thread or need a server request.
// Full histories and file contents can be large enough to stall other readers.
function canShareReader(method: string, params: unknown): boolean {
    switch (method) {
        case 'thread/read': return record(params).includeTurns === false
        case 'thread/turns/list': return record(params).itemsView === 'notLoaded'
        case 'thread/list': return record(params).useStateDbOnly === true
        case 'thread/queue/list':
        case 'project/list':
        case 'project/read':
        case 'model/list':
        case 'fs/getMetadata':
        case 'fs/readDirectory':
            return true
        default: return false
    }
}
// Identical history pages can share a result while still using a dedicated socket.
function canShareThreadRead(method: string, params: unknown): boolean {
    return (method === 'thread/read' && record(params).includeTurns === false) ||
        method === 'thread/items/list' || method === 'thread/items/read' ||
        method === 'thread/turns/list' || method === 'thread/queue/list'
}
type RecapResult = Extract<NativeCommandResult, { command: 'recap' }>
type RecapRun = {
    controller: AbortController
    state: 'running' | 'canceled' | 'finished'
    expiresAt: number
    promise?: Promise<RecapResult>
}
function settingsSnapshot(value: NativeRecord): NativeRecord {
    return { ...value, effort: Object.hasOwn(value, 'effort') ? value.effort : value.reasoningEffort ?? null }
}
function settingsMatch(current: NativeRecord, patch: NativeRecord): boolean {
    return Object.entries(patch).every(([key, value]) => {
        // A cleared tier is reported as "default" by recent app servers.
        if (key === 'serviceTier' && value === null && current[key] === 'default') return true
        if (key === 'collaborationMode' && value !== null && typeof value === 'object' && !Array.isArray(value))
            return nativeModeSettingsMatch(record(current[key]), record(value))
        return isDeepStrictEqual(current[key], value)
    })
}
function structuredRequestTransport(client: NativeConnection): CodexStructuredRequestTransport {
    return {
        request: (method, params) => client.request(method, params),
        subscribe: listener => {
            client.listeners.add(listener)
            return () => { client.listeners.delete(listener) }
        },
        rejectRequest: (id, helperId) => {
            // The helper fails and releases this connection immediately afterwards.
            void client.reply(String(id), helperId, {
                error: { code: -32601, message: 'Temporary helpers do not accept interaction requests' },
            }).catch(() => {})
        },
    }
}
export function fallbackThread(thread: NativeRecord): boolean {
    const source = thread.source
    return (
        thread.provenanceUnknown !== true &&
        thread.ephemeral !== true &&
        !thread.parentThreadId &&
        !thread.parent_thread_id &&
        (source === 'cli' || source === 'vscode') &&
        thread.threadSource !== 'agent_created_thread' &&
        thread.threadSource !== 'ambient_suggestions' &&
        !/exec|subagent/i.test(String(thread.originator ?? ''))
    )
}
export class NativeService {
    private disposed = false
    private reader?: Reader
    private activeReads = 0
    // One service per endpoint and namespace. Invalidation detaches the group
    // without canceling existing callers or retaining completed responses.
    private readonly pendingReads = new Map<string, Map<string, Promise<unknown>>>()
    private shareRead<T>(threadId: string, key: string, read: () => Promise<T>): Promise<T> {
        const group = this.pendingReads.get(threadId) ?? new Map<string, Promise<unknown>>()
        const pending = group.get(key)
        if (pending) return pending as Promise<T>
        this.pendingReads.set(threadId, group)
        const result = read().finally(() => {
            group.delete(key)
            if (!group.size && this.pendingReads.get(threadId) === group) this.pendingReads.delete(threadId)
        })
        group.set(key, result)
        return result
    }
    private async mutate<T>(threadId: string, write: () => Promise<T>): Promise<T> {
        this.pendingReads.delete(threadId)
        try {
            return await write()
        } finally {
            // Reads started during a write may still reflect the previous state,
            // even if the daemon applied the write and its reply was lost.
            this.pendingReads.delete(threadId)
        }
    }
    dispose(): void {
        this.disposed = true
        this.pendingReads.clear()
        this.sideQuestions.dispose()
        for (const run of this.recapRuns.values()) run.controller.abort()
        this.invalidateDesktopWorkspaces()
        this.catalogEvents.dispose()
        for (const entry of this.subscriptions.values()) clearTimeout(entry.timer)
        this.subscriptions.clear()
        this.recentUsage.clear()
        for (const client of [...this.connections])
            client.close('Native machine connection changed')
        this.connections.clear()
    }
    messageInput(threadId: string, message: string) {
        return messageInput(this, threadId, message)
    }
    suggestions(threadId: string, query: string, scope?: 'files' | 'catalog') {
        return mentionSuggestions(this, threadId, query, scope)
    }
    private subscriptions = new Map<string, Subscription>()
    // Metadata-only resume does not replay tokenUsage. Keep the last report
    // across short-lived subscriptions, scoped to this daemon and namespace.
    private recentUsage = new Map<string, { value: NativeRecord; at: number }>()
    private desktopAccess?: (threadId: string) => Promise<boolean>
    setDesktopAccess(access: (threadId: string) => Promise<boolean>): void {
        this.desktopAccess = access
    }
    private connections = new Set<NativeConnection>()
    private continuing = new Set<string>()
    private commandRuns = new Map<string, Promise<unknown>>()
    private recapRuns = new Map<string, RecapRun>()
    private recapRequests = new Map<string, RecapRun>()
    private readonly sideQuestions = new SideQuestions()
    private catalogEvents = new NativeCatalogEvents(() => this.connection())
    private desktopWorkspaces?: DesktopWorkspaceLookup
    private identities = createWorkspaceIdentityReader(async (path, args, timeout) => {
        const response = record(await this.call('command/exec', {
            command: ['git', ...args], cwd: path, timeoutMs: timeout,
            outputBytesCap: 16_384, sandboxPolicy: { type: 'readOnly', networkAccess: false },
        }, Date.now() + timeout))
        if (response.exitCode !== 0) throw new Error('Native Git identity unavailable')
        return text(response.stdout) ?? ''
    })
    constructor(
        readonly config: NativeConfig,
        private createConnection = (maxPayload?: number) => new NativeConnection(config.endpoint!, config.token, maxPayload)
    ) {}
    private connection(maxPayload?: number): NativeConnection {
        if (this.disposed) throw new Error('Native machine connection changed')
        if (this.connections.size >= 64 && this.reader?.active === 0) this.reader.client.close()
        if (this.connections.size >= 64) throw new Error('Native connection limit reached')
        const client = this.createConnection(maxPayload)
        this.connections.add(client)
        client.listeners.add((event) => {
            if (event.method === 'hapi/disconnected') {
                this.connections.delete(client)
                return
            }
            if (!this.pendingReads.size) return
            const params = record(event.params)
            const id = text(params.threadId) ?? text(record(params.thread).id) ?? text(record(params.params).threadId)
            if (id) this.pendingReads.delete(id)
            else this.pendingReads.clear()
        })
        return client
    }
    // A PTY belongs to a single RPC connection until its viewer leaves.
    terminalConnection(): NativeConnection {
        return this.connection()
    }
    authorized(namespace: string): boolean {
        return Boolean(
            this.config.endpoint &&
                this.config.namespace !== undefined &&
                namespace === this.config.namespace
        )
    }
    async call(method: string, params: unknown, deadline?: number, maxPayload?: number): Promise<unknown> {
        const threadId = text(record(params).threadId)
        if (threadId && (method.startsWith('thread/') || method.startsWith('turn/')) && !canShareThreadRead(method, params))
            return this.mutate(threadId, () => this.dispatch(method, params, deadline, maxPayload))
        return this.dispatch(method, params, deadline, maxPayload)
    }
    private async dispatch(method: string, params: unknown, deadline?: number, maxPayload?: number): Promise<unknown> {
        if (deadline !== undefined)
            return this.withConnection((client) => client.request(method, params), deadline, maxPayload)
        if (maxPayload === undefined && canShareReader(method, params))
            return this.withReader(client => client.request(method, params))
        const client = this.connection(maxPayload)
        try {
            return await client.request(method, params)
        } finally {
            client.close()
        }
    }
    private async withReader<T>(action: (client: NativeConnection) => Promise<T>): Promise<T> {
        // Count handshake waiters and reads still draining on retired sockets.
        if (this.activeReads >= NATIVE_REQUEST_LIMIT) throw new Error('Native request limit reached')
        // Publish before the first await. NativeConnection shares its initialize
        // promise and correlates concurrent replies by JSON-RPC id.
        const reader = this.reader ??= this.createReader()
        clearTimeout(reader.idle)
        this.activeReads++
        reader.active++
        try {
            return await action(reader.client)
        } catch (error) {
            // An RPC error is still a valid reply. Retire on transport failure only.
            if (!(error instanceof NativeRpcError) && this.reader === reader) this.reader = undefined
            throw error
        } finally {
            this.activeReads--
            if (--reader.active === 0) {
                if (this.reader !== reader) reader.client.close()
                else {
                    reader.idle = setTimeout(() => reader.client.close(), 10_000)
                    reader.idle.unref()
                }
            }
        }
    }
    private createReader(): Reader {
        const reader: Reader = { client: this.connection(), active: 0 }
        reader.client.listeners.add(event => {
            if (event.method !== 'hapi/request' && event.method !== 'hapi/disconnected') return
            clearTimeout(reader.idle)
            if (this.reader === reader) {
                this.reader = undefined
                this.pendingReads.clear()
            }
            if (event.method === 'hapi/request') {
                // The daemon may broadcast auth refreshes to every client. Never
                // answer from a reader. Let the last in-flight read close it.
                reader.client.requests.clear()
                if (reader.active === 0) reader.client.close()
            }
        })
        return reader
    }
    async withConnection<T>(
        action: (client: NativeConnection) => Promise<T>,
        deadline?: number,
        maxPayload?: number
    ): Promise<T> {
        if (deadline !== undefined && deadline <= Date.now())
            throw new Error('Native directory operation timed out')
        const client = this.connection(maxPayload)
        const timer =
            deadline === undefined
                ? undefined
                : setTimeout(
                      () => client.close('Native directory operation timed out'),
                      Math.max(1, deadline - Date.now())
                  )
        try {
            await client.connect()
            if (deadline !== undefined && deadline <= Date.now())
                throw new Error('Native directory operation timed out')
            return await action(client)
        } finally {
            clearTimeout(timer)
            client.close()
        }
    }
    private displayMetadata(threadId: string) {
        // Only overlapping display requests share this snapshot. Keep the
        // capability check tied to the socket that answered the metadata read.
        return this.shareRead(threadId, 'metadata', () => this.withReader(async client => {
            const state = await client.request('thread/read', { threadId, includeTurns: false })
            return { state, userAgent: client.initialization?.userAgent }
        }))
    }
    async readThread(threadId: string, mode?: 'shared'): Promise<unknown> {
        try {
            if (mode === 'shared') return (await this.displayMetadata(threadId)).state
            return await this.control(threadId, 'thread/read', { includeTurns: false })
        } catch (error) {
            // A newly created empty thread may not have a rollout yet. Its creating
            // connection owns the live native metadata until first input is accepted.
            const live = this.subscriptions.get(threadId)
            if (live) return live.attached
            throw error
        }
    }
    /** Verify membership and read metadata on one connection to the owning daemon. */
    async readLoadedDesktopThread(threadId: string): Promise<NativeRecord> {
        return this.withConnection(client => this.loadedDesktopThread(client, threadId), Date.now() + 10_000)
    }
    private async loadedDesktopThread(client: NativeConnection, threadId: string): Promise<NativeRecord> {
        const deadline = Date.now() + 10_000
        const seen = new Set<string>()
        let cursor: string | undefined
        for (let page = 0; page < 100 && Date.now() < deadline; page++) {
            const loaded = record(await client.request('thread/loaded/list', { limit: 100, cursor }))
            if (!Array.isArray(loaded.data)) throw new Error('Invalid loaded Desktop thread list')
            if (loaded.data.includes(threadId)) {
                const thread = record(record(await client.request('thread/read', { threadId, includeTurns: false })).thread)
                const source = thread.source
                if (thread.id !== threadId || thread.ephemeral === true || thread.parentThreadId || thread.parent_thread_id ||
                    (source !== null && typeof source === 'object') || (typeof source === 'string' && /subagent/i.test(source))) {
                    throw new Error('Only persistent user-root Desktop threads can be attached')
                }
                const cwd = text(thread.cwd)
                if (!cwd || !(posix.isAbsolute(cwd) || win32.isAbsolute(cwd))) throw new Error('Desktop thread has no absolute working directory')
                return thread
            }
            cursor = text(loaded.nextCursor)
            if (!cursor) break
            if (seen.has(cursor)) throw new Error('Desktop loaded-thread cursor repeated')
            seen.add(cursor)
        }
        throw new Error('Thread is not loaded in the Desktop daemon')
    }
    private async resumeThread(client: NativeConnection, threadId: string) {
        if (await this.desktopAccess?.(threadId)) await this.loadedDesktopThread(client, threadId)
        return this.mutate(threadId, () => client.request('thread/resume', { threadId, excludeTurns: true }))
    }
    detachDesktopThread(threadId: string): void {
        this.pendingReads.delete(threadId)
        const entry = this.subscriptions.get(threadId)
        if (!entry) return
        clearTimeout(entry.timer)
        this.subscriptions.delete(threadId)
        entry.client.close('Desktop thread detached')
    }
    pendingRequests(threadId: string) {
        const entry = this.subscriptions.get(threadId)
        return entry ? [...entry.client.requests.values()].filter(request => record(request.params).threadId === threadId) : []
    }
    subscribeCatalog(listener: (event: NativeEvent) => void, observer?: NativeCatalogObserver): Promise<() => void> {
        return this.catalogEvents.subscribe(listener, observer)
    }
    async items(threadId: string, params: NativeRecord, mode?: 'shared'): Promise<unknown> {
        try {
            return await this.control(threadId, 'thread/items/list', params, mode)
        } catch (error) {
            const empty = this.subscriptions.get(threadId)?.empty
            if (
                empty &&
                error instanceof Error &&
                /not materialized yet|not supported yet|no rollout found/.test(error.message)
            ) {
                return { data: [], nextCursor: null, backwardsCursor: null }
            }
            throw error
        }
    }
    outline(threadId: string, cursor: string | null, stopIds?: string[]) {
        return nativeOutlinePage((params) => this.control(threadId, 'thread/turns/list', params, 'shared'), cursor, stopIds)
    }
    turnContext(threadId: string, turnId: string, itemId: string) {
        return nativeTurnContext((params) => this.items(threadId, params, 'shared'), turnId, itemId)
    }

    item(threadId: string, turnId: string, itemId: string) {
        return nativeItemLookup(params => this.control(threadId, 'thread/items/read', params, 'shared'), turnId, itemId)
    }
    isCreatingEmpty(threadId: string): boolean {
        const entry = this.subscriptions.get(threadId)
        return entry?.creating === true && entry.empty === true
    }
    async startThread(
        params: NativeRecord,
        initial?: { text: string; clientId: string }
    ): Promise<NativeRecord> {
        this.reserveSubscription()
        const client = this.connection()
        try {
            const response = record(await client.request('thread/start', params))
            const threadId = text(record(response.thread).id)
            if (!threadId) throw new Error('Native thread creation returned no ID')
            const entry: Subscription = {
                client,
                live: new NativeLiveText(),
                users: 0,
                attached: Promise.resolve(response),
                creating: true,
                empty: true,
                snapshot: settingsSnapshot(response),
                denials: new CodexGuardianDenials(),
                autoTitle: text(record(response.thread).name)?.trim() ? undefined : {},
            }
            this.subscriptions.set(threadId, entry)
            client.listeners.add((event) => {
                const params = record(event.params)
                entry.denials?.observe(threadId, event.method, params)
                if (params.threadId === threadId) this.observeActivity(threadId, entry, event, params)
                this.observeFirstPrompt(threadId, entry, event.method, params)
                if (event.method === 'turn/started' && params.threadId === threadId)
                    entry.empty = false
                if (event.method === 'thread/settings/updated' && params.threadId === threadId) {
                    const settings = record(params.threadSettings)
                    entry.snapshot = { ...entry.snapshot, ...settings }
                    Object.assign(response, settings)
                }
                if (
                    event.method === 'hapi/disconnected' &&
                    this.subscriptions.get(threadId) === entry
                ) {
                    this.pendingReads.delete(threadId)
                    clearTimeout(entry.timer)
                    this.subscriptions.delete(threadId)
                }
            })
            this.scheduleRelease(threadId, entry, 60_000)
            if (initial) {
                entry.empty = false
                try {
                    response.queued = await this.mutate(threadId, () => client.request('thread/queue/add', {
                        threadId,
                        clientUserMessageId: initial.clientId,
                        input: [{ type: 'text', text: initial.text, text_elements: [] }],
                    }))
                } catch (error) {
                    response.initialMessageError =
                        error instanceof Error ? error.message : String(error)
                }
            }
            return response
        } catch (error) {
            client.close()
            throw error
        }
    }
    private observeFirstPrompt(threadId: string, entry: Subscription, method: string, params: NativeRecord): void {
        const candidate = entry.autoTitle
        if (!candidate) return
        if (method === 'hapi/disconnected' || (params.threadId === threadId &&
            (method === 'thread/name/updated' || method === 'thread/archived' || method === 'thread/deleted'))) {
            entry.autoTitle = undefined
            candidate.run?.abort()
            return
        }
        if (params.threadId !== threadId || candidate.run ||
            (method !== 'item/started' && method !== 'item/completed')) return
        const item = record(params.item)
        if (item.type !== 'userMessage' || !Array.isArray(item.content)) return
        const input = item.content.map(record).filter(part => part.type === 'text')
            .map(part => text(part.text) ?? '').join('\n')
        const { body, annotations } = splitCodexInputContext(input)
        const prompt = [body, ...annotations.map(annotation => annotation.annotation)].filter(Boolean).join('\n').trim()
        if (!prompt) {
            entry.autoTitle = undefined
            return
        }

        // Keep the creating connection alive while its title is pending, even
        // if the browser leaves. It observes a competing rename or archive.
        const run = candidate.run = new AbortController()
        clearTimeout(entry.timer)
        entry.users++
        void this.withConnection(async client => {
            const response = record(await entry.attached)
            const source = record(response.thread)
            const { model, modelProvider, cwd } = entry.snapshot ?? response
            const name = await codexTitle(structuredRequestTransport(client), threadId, source, prompt, {
                settings: { model, modelProvider, cwd }, signal: run.signal,
            })
            if (!name || run.signal.aborted) return
            const current = record(record(await client.request('thread/read', { threadId, includeTurns: false })).thread)
            // The installed name API has no compare-and-set option. Recheck
            // the daemon's name immediately before writing, like Desktop.
            if (current.id === threadId && !text(current.name)?.trim() && !run.signal.aborted) {
                entry.autoTitleWrite = this.mutate(threadId, () => client.request('thread/name/set', { threadId, name }))
                await entry.autoTitleWrite
            }
        }).catch(() => {
            // Title generation is optional and cannot fail or retry the user's send.
        }).finally(() => {
            entry.autoTitleWrite = undefined
            if (entry.autoTitle === candidate) entry.autoTitle = undefined
            if (this.subscriptions.get(threadId) === entry) this.release(threadId, entry)
        })
    }
    private desktopOwner?: () => NativeService | undefined
    private desktopSnapshot?: { until: number; read: Promise<DesktopWorkspaceState> }
    setDesktopStateOwner(owner: () => NativeService | undefined): void { this.desktopOwner = owner }

    desktop(deadline = Date.now() + 5000): Promise<DesktopWorkspaceState> {
        if (this.desktopSnapshot && this.desktopSnapshot.until > Date.now()) return this.desktopSnapshot.read
        const read = this.readDesktopState(deadline)
        this.desktopSnapshot = { until: Date.now() + 10_000, read }
        return read
    }
    private async readDesktopState(deadline: number): Promise<DesktopWorkspaceState> {
        const { desktopStatePath, desktopHostId = 'local' } = this.config
        try {
            const owner = this.desktopOwner ? this.desktopOwner() : this
            let state: NativeRecord
            if (!this.config.desktopStateEndpointId && desktopStatePath) {
                state = await mountedDesktopState(desktopStatePath, deadline)
            } else if (owner) {
                state = await owner.withConnection(client => daemonDesktopState(client, deadline), deadline, 12 * 1024 * 1024)
            } else return { projects: [], membership: 'fallback' }
            if (!('local-projects' in state || 'remote-projects' in state || 'thread-project-assignments' in state))
                return { projects: [], membership: 'fallback' }
            return { state, projects: desktopProjects(state, desktopHostId), membership: 'desktop' }
        } catch {
            return { projects: [], membership: 'fallback' }
        }
    }
    invalidateDesktopWorkspaces(): void { this.desktopSnapshot = undefined; this.desktopWorkspaces?.invalidate() }

    desktopWorkspaceLookup(): DesktopWorkspaceLookup | undefined {
        return this.desktopWorkspaces ??= new DesktopWorkspaceLookup({
            hostId: this.config.desktopHostId ?? 'local',
            desktop: deadline => this.desktop(deadline),
            projects: deadline => listDaemonProjects(this, deadline),
            select: (values, desktop, deadline, keys) => this.selectDesktopProjects(values, desktop, deadline, keys),
        })
    }

    async withDesktopWorkspaces(threads: NativeRecord[]): Promise<NativeRecord[]> {
        return this.desktopWorkspaceLookup()?.enrich(threads) ?? threads
    }

    /** Shared by catalog migration and page/known-thread display enrichment. */
    private async selectDesktopProjects(threads: NativeRecord[], desktop: DesktopWorkspaceState, deadline: number,
        projectKeys?: ReadonlyMap<string, string>): Promise<Map<string, DesktopProject>> {
        if (!desktop.state) return new Map()
        const hostId = this.config.desktopHostId ?? 'local'
        const selected = desktopThreadSelection(desktop.state, hostId, threads, new Map(), projectKeys)
        const unresolved = threads.filter(thread => !selected.has(String(thread.id)) && needsDesktopIdentity(desktop.state, thread))
        if (!unresolved.length) return selected
        const paths = [...new Set([
            ...desktop.projects.flatMap(project => project.rootPaths ?? [project.path]),
            ...unresolved.map(thread => text(thread.cwd)).filter((path): path is string => Boolean(path)),
        ])].slice(0, 512)
        const identities = new Map<string, WorkspaceIdentity>()
        for (let offset = 0; offset < paths.length; offset += 4) {
            if (Date.now() >= deadline) break
            await Promise.allSettled(paths.slice(offset, offset + 4).map(async path => {
                identities.set(path, await this.identities(path, deadline))
            }))
        }
        return desktopThreadSelection(desktop.state, hostId, threads, identities, projectKeys)
    }
    async catalog(params: {
        cursor?: string
        limit: number
        projectId?: string
        catalog?: string
        parentThreadId?: string
        deadline?: number
        boundedMigration?: boolean
    }): Promise<NativeRecord> {
        const deadline = params.deadline ?? Date.now() + 5000
        const checkBudget = () => {
            if (Date.now() >= deadline) throw new Error('Native directory operation timed out')
        }
        checkBudget()
        const background = params.catalog === 'background'
        const canonicalProjects = params.boundedMigration ? Promise.resolve([]) : listDaemonProjects(this, deadline).catch(() => [])
        const page = record(
            await this.call(
                'thread/list',
                {
                    cursor: params.cursor,
                    limit: params.limit,
                    archived: false,
                    sourceKinds: background
                        ? [
                              'cli',
                              'vscode',
                              'exec',
                              'appServer',
                              'subAgent',
                              'subAgentReview',
                              'subAgentCompact',
                              'subAgentThreadSpawn',
                              'subAgentOther',
                              'unknown',
                          ]
                        : ['cli', 'vscode'],
                    parentThreadId: params.parentThreadId,
                    useStateDbOnly: true,
                    sortKey: 'updated_at',
                },
                deadline
            )
        )
        checkBudget()
        const desktop = await this.desktop(deadline)
        checkBudget()
        const threads = Array.isArray(page.data) ? page.data.map(record) : []
        // Empty newly-started threads are not in app-server's durable catalog until
        // their first input. Keep its authoritative start response while HAPI owns
        // the creating connection so changing launch/workspace modes is visible.
        if (!params.cursor) {
            const creating = await Promise.all([...this.subscriptions.values()].filter(entry => entry.creating && entry.empty).map(async entry => {
                try { return record(record(await entry.attached).thread) } catch { return {} }
            }))
            for (const thread of creating) {
                if (text(thread.id) && !threads.some(existing => existing.id === thread.id)) threads.unshift(thread)
            }
        }
        // State-db catalog rows omit provenance on some daemon versions. Resolve only this
        // page, four requests at a time, without loading any conversation items.
        if (desktop.membership === 'fallback' || background) {
            await this.withConnection(async (client) => {
                for (let offset = 0; offset < threads.length; offset += 4) {
                    checkBudget()
                    await Promise.all(
                        threads.slice(offset, offset + 4).map(async (thread, index) => {
                            if (thread.source !== 'cli' && thread.source !== 'vscode') return
                            try {
                                const details = record(
                                    record(
                                        await client.request('thread/read', {
                                            threadId: thread.id,
                                            includeTurns: false,
                                        })
                                    ).thread
                                )
                                threads[offset + index] = { ...thread, ...details }
                            } catch {
                                threads[offset + index] = { ...thread, provenanceUnknown: true }
                            }
                        })
                    )
                }
                checkBudget()
            }, deadline)
        }
        const selected = await this.selectDesktopProjects(threads, desktop, deadline)
        if (!desktop.state) checkBudget()
        // Migration examines exactly its bounded interactive thread page. Native
        // project IDs prove membership without enumerating the global project list.
        const knownProjects = params.boundedMigration
            ? [...new Set(threads.map(thread => text(thread.projectId)).filter((id): id is string => Boolean(id)))]
                .map(id => ({ id, name: id, roots: [] }))
            : await canonicalProjects
        const canonical = projectMemberships(knownProjects, desktop, this.config.desktopHostId ?? 'local')
        const isHapiThread = (thread: NativeRecord) => thread.originator === 'hapi-native' && thread.threadSource === 'user'
            && thread.ephemeral !== true && !thread.parentThreadId && !thread.parent_thread_id
            && !desktopHidesThread(desktop.state, thread)
        for (const thread of threads) {
            if (isHapiThread(thread) && !text(thread.projectId)) selected.delete(String(thread.id))
            const project = canonical.get(String(thread.projectId))
            if (project && !desktopExcludesThread(desktop.state, thread) && (fallbackThread(thread) || isHapiThread(thread))) selected.set(String(thread.id), project)
        }
        const projects = [...new Map([...desktop.projects, ...canonical.values()].map(project => [project.id, project])).values()]
        const data = threads
            .filter((thread) => {
                const membership = selected.get(String(thread.id))
                const ordinary =
                    desktop.membership === 'desktop' ? Boolean(membership) || isHapiThread(thread) : fallbackThread(thread) || isHapiThread(thread)
                if (background)
                    return (
                        !membership &&
                        !isHapiThread(thread) &&
                        (Boolean(thread.parentThreadId) ||
                            Boolean(thread.parent_thread_id) ||
                            (thread.source !== 'cli' && thread.source !== 'vscode') ||
                            thread.threadSource === 'agent_created_thread')
                    )
                return ordinary && (!params.projectId || membership?.id === params.projectId || thread.projectId === params.projectId)
            })
            .map((thread) => ({
                ...thread,
                desktopProjectId: selected.get(String(thread.id))?.id ?? null,
                desktopProject: selected.get(String(thread.id)) ?? null,
            }))
        return { ...page, data, projects, membership: desktop.membership }
    }
    private reserveSubscription(): void {
        if (this.subscriptions.size < 32) return
        for (const [id, entry] of this.subscriptions) {
            if (entry.users || entry.empty || entry.client.requests.size) continue
            this.detachDesktopThread(id)
            return
        }
        throw new Error('Native subscription limit reached')
    }
    private observeActivity(threadId: string, entry: Subscription, event: NativeEvent, params: NativeRecord): void {
        if (event.method === 'thread/closed') {
            // A WebSocket can outlive the thread it was watching. End the SSE
            // stream too, so the next viewer acquires a fresh subscription.
            entry.client.close('Native thread closed')
            return
        }
        if (event.method === 'thread/tokenUsage/updated' && params.tokenUsage) {
            this.recentUsage.delete(threadId)
            this.recentUsage.set(threadId, { value: record(params.tokenUsage), at: Date.now() })
            if (this.recentUsage.size > 128) this.recentUsage.delete(this.recentUsage.keys().next().value!)
        } else if (['thread/rolledBack', 'thread/reverted', 'thread/deleted'].includes(event.method)) {
            this.recentUsage.delete(threadId)
        }
        this.catalogEvents.observeThreadActivity(event)
        const wasActive = entry.live.active
        entry.live.observe(event.method, params)
        if (!entry.users && !entry.empty && wasActive !== entry.live.active)
            this.scheduleRelease(threadId, entry)
    }
    private acquire(threadId: string): Subscription {
        let entry = this.subscriptions.get(threadId)
        if (!entry) {
            this.reserveSubscription()
            const client = this.connection()
            entry = {
                client,
                live: new NativeLiveText(),
                users: 0,
                attached: this.resumeThread(client, threadId),
            }
            const current = entry
            current.denials = new CodexGuardianDenials()
            void current.attached.then(state => {
                current.snapshot ??= settingsSnapshot(record(state))
                current.live.active ??= record(record(record(state).thread).status).type === 'active'
            }).catch(() => {})
            client.listeners.add((event) => {
                const params = record(event.params)
                current.denials?.observe(threadId, event.method, params)
                if (params.threadId === threadId) this.observeActivity(threadId, current, event, params)
                if (event.method === 'thread/settings/updated' && params.threadId === threadId) {
                    current.snapshot = { ...current.snapshot, ...record(params.threadSettings) }
                }
                if (
                    event.method === 'hapi/disconnected' &&
                    this.subscriptions.get(threadId) === current
                ) {
                    this.pendingReads.delete(threadId)
                    clearTimeout(current.timer)
                    this.subscriptions.delete(threadId)
                }
            })
            void entry.attached.catch(() => {
                if (this.subscriptions.get(threadId) === current)
                    this.subscriptions.delete(threadId)
                client.close()
            })
            this.subscriptions.set(threadId, entry)
        }
        clearTimeout(entry.timer)
        entry.users++
        return entry
    }
    turnControlState(threadId: string) {
        return this.shareRead(threadId, 'active-turn', () => this.readTurnControlState(threadId))
    }
    private async readTurnControlState(threadId: string): Promise<{ activeTurn: NativeRecord | null; interruptedTurnId?: string }> {
        const entry = this.subscriptions.get(threadId)
        if (entry?.empty) return { activeTurn: null }
        const { state, userAgent } = await this.displayMetadata(threadId)
        const status = record(record(record(state).thread).status).type
        if (status !== 'active' && (status !== 'idle' || !supportsCodexContinuation(userAgent)))
            return { activeTurn: null }
        const page = record(await this.call('thread/turns/list', {
            threadId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded',
        }))
        const turn = record(Array.isArray(page.data) ? page.data[0] : undefined)
        if (status === 'idle' && turn.status === 'interrupted' && typeof turn.id === 'string')
            return { activeTurn: null, interruptedTurnId: turn.id }
        return { activeTurn: status === 'active' && turn.status === 'inProgress' ? turn : null }
    }
    async continueTurn(threadId: string, turnId: string): Promise<boolean> {
        if (this.continuing.has(threadId)) return false
        this.continuing.add(threadId)
        try {
            return await this.mutate(threadId, () => this.withConnection(client => supportsCodexContinuation(client.initialization?.userAgent)
                ? continueCodexTurn((method, params) => client.request(method, params), threadId, turnId)
                : Promise.resolve(false)))
        } finally {
            this.continuing.delete(threadId)
        }
    }
    async resumeQueuedThread(threadId: string): Promise<void> {
        const existing = this.subscriptions.get(threadId)
        const entry = this.acquire(threadId)
        try {
            await entry.attached
            if (!existing) return
            // The daemon can unload a thread while its subscription is cached.
            // An attach that was still in flight may already have fixed it.
            const state = record(await entry.client.request('thread/read', { threadId, includeTurns: false }))
            if (record(record(state.thread).status).type === 'notLoaded') {
                await this.resumeThread(entry.client, threadId)
            }
        } finally {
            this.release(threadId, entry)
        }
    }
    async subscribe(threadId: string, listener: (event: NativeEvent) => void): Promise<() => void> {
        const entry = this.acquire(threadId)
        const filtered = (event: NativeEvent) => {
            const params = record(event.params),
                requestParams = record(params.params)
            const target =
                text(params.threadId) ??
                text(record(params.thread).id) ??
                text(requestParams.threadId)
            if (
                event.method === 'hapi/disconnected' ||
                target === threadId ||
                (event.method === 'hapi/requestResolved' && !target)
            )
                listener(event)
        }
        try {
            // No await between the prefix and registration for subsequent deltas.
            entry.live.replay(listener)
            entry.client.listeners.add(filtered)
            const state = await entry.attached
            const usage = this.recentUsage.get(threadId)
            listener({
                method: 'hapi/ready',
                params: {
                    ...record(state),
                    ...(usage && Date.now() - usage.at < 30 * 60_000 ? { tokenUsage: usage.value } : {}),
                    // The attach response is retained for the subscription lifetime.
                    // Other clients may have changed settings since it resolved.
                    threadSettings: entry.snapshot ?? settingsSnapshot(record(state)),
                    requests: [...entry.client.requests.values()].filter(
                        (r) => record(r.params).threadId === threadId
                    ),
                },
            })
        } catch (error) {
            entry.client.listeners.delete(filtered)
            this.release(threadId, entry)
            throw error
        }
        let released = false
        return () => {
            if (released) return
            released = true
            entry.client.listeners.delete(filtered)
            this.release(threadId, entry)
        }
    }
    private release(threadId: string, entry: Subscription): void {
        entry.users--
        if (entry.users > 0) return
        this.scheduleRelease(threadId, entry)
    }
    private scheduleRelease(threadId: string, entry: Subscription, delay = entry.live.active ? 300_000 : 5000): void {
        clearTimeout(entry.timer)
        entry.timer = setTimeout(() => {
            if (entry.users === 0 && this.subscriptions.get(threadId) === entry) {
                this.subscriptions.delete(threadId)
                entry.client.close()
            }
        }, delay)
        entry.timer.unref()
    }
    async control(threadId: string, method: string, params: NativeRecord, mode?: 'shared'): Promise<unknown> {
        // Only display reads opt in. Mutation preconditions and submission reconciliation always read afresh.
        if (mode === 'shared' && canShareThreadRead(method, params)) {
            const ordered = Object.fromEntries(Object.keys(params).sort().map(key => [key, params[key]]))
            return this.shareRead(threadId, JSON.stringify([method, ordered]), () => this.call(method, { ...params, threadId }))
        }
        if (method === 'thread/name/set') {
            const entry = this.subscriptions.get(threadId)
            if (entry?.autoTitle) {
                entry.autoTitle.run?.abort()
                entry.autoTitle = undefined
            }
            // A manual rename that arrives during an already-issued write
            // must be the last one the daemon receives from this Hub.
            if (entry?.autoTitleWrite) await entry.autoTitleWrite.catch(() => {})
        }
        // Controls use a separate connection and never wait for the subscription or history page.
        return this.call(method, { ...params, threadId })
    }
    private recapRequestKey(threadId: string, clientId: string): string {
        // The service instance already belongs to one configured namespace and endpoint.
        return JSON.stringify([threadId, clientId])
    }
    private pruneRecapRequests(): void {
        for (const [key, run] of this.recapRequests) {
            if (run.state !== 'running' && run.expiresAt < Date.now()) this.recapRequests.delete(key)
        }
        if (this.recapRequests.size < 256) return
        for (const [key, run] of this.recapRequests) {
            if (run.state !== 'running') this.recapRequests.delete(key)
            if (this.recapRequests.size < 256) break
        }
    }
    cancelRecap(threadId: string, clientId: string): { canceled: boolean } {
        this.pruneRecapRequests()
        const key = this.recapRequestKey(threadId, clientId)
        let run = this.recapRequests.get(key)
        if (run?.state === 'finished') return { canceled: false }
        // Retain cancellation briefly when its request overtakes the start POST at a proxy.
        if (!run) {
            run = { controller: new AbortController(), state: 'canceled', expiresAt: Date.now() + 5 * 60_000 }
            this.recapRequests.set(key, run)
        }
        run.state = 'canceled'
        run.controller.abort()
        return { canceled: true }
    }
    async recap(threadId: string, clientId?: string): Promise<RecapResult> {
        this.pruneRecapRequests()
        const key = this.recapRequestKey(threadId, clientId ?? crypto.randomUUID())
        const existing = this.recapRequests.get(key)
        if (existing?.state === 'canceled') throw new NativeThreadCommandError(409, 'Recap was canceled.')
        if (existing?.promise) return existing.promise
        if (this.recapRuns.has(threadId)) throw new NativeThreadCommandError(409, 'A recap is already being generated.')
        const run: RecapRun = { controller: new AbortController(), state: 'running', expiresAt: Date.now() + 5 * 60_000 }
        this.recapRequests.set(key, run)
        this.recapRuns.set(threadId, run)
        const pending = (async (): Promise<RecapResult> => {
            try {
                const source = this.subscriptions.get(threadId)
                const settings = source?.snapshot ?? (source ? record(await source.attached) : undefined)
                const result = await this.withConnection(client => codexRecap(
                    structuredRequestTransport(client), threadId, { settings, signal: run.controller.signal }
                ))
                if (run.controller.signal.aborted) throw new NativeThreadCommandError(409, 'Recap was canceled.')
                return clientId ? { ...result, clientId } : result
            } catch (error) {
                throw error instanceof NativeThreadCommandError ? error : new NativeThreadCommandError(409, error instanceof Error ? error.message : String(error))
            } finally {
                run.state = run.controller.signal.aborted ? 'canceled' : 'finished'
                run.expiresAt = Date.now() + 5 * 60_000
                if (this.recapRuns.get(threadId) === run) this.recapRuns.delete(threadId)
            }
        })()
        run.promise = pending
        return pending
    }
    askSideQuestion(threadId: string, request: SideQuestionRequest) {
        return this.sideQuestions.ask(threadId, request, signal => this.withConnection(client => codexSideQuestion(
            structuredRequestTransport(client), threadId, request.question,
            { settings: this.subscriptions.get(threadId)?.snapshot, signal, timeoutMs: 60_000 },
        )))
    }
    cancelSideQuestion(threadId: string, clientId: string) {
        return this.sideQuestions.cancel(threadId, clientId)
    }
    guardianDenial(threadId: string) {
        return this.subscriptions.get(threadId)?.denials?.show() ?? null
    }
    async retryGuardianDenial(threadId: string, reviewId: string): Promise<void> {
        const entry = this.subscriptions.get(threadId)
        if (entry?.snapshot?.approvalsReviewer !== 'auto_review') {
            throw new NativeThreadCommandError(409, 'Automatic review must be active to retry a denied action')
        }
        const event = entry.denials?.claim(reviewId)
        if (!event) throw new NativeThreadCommandError(409, 'This native denial is no longer available for a one-time retry')
        try {
            await this.control(threadId, 'thread/approveGuardianDeniedAction', { event })
        } catch (error) {
            throw new NativeThreadCommandError(502,
                `Native retry was not confirmed; check the conversation before another attempt: ${error instanceof Error ? error.message : String(error)}`)
        }
    }
    threadCommandState(threadId: string, mode?: 'shared') {
        const read = () => this.readThreadCommandState(threadId)
        return mode === 'shared' ? this.shareRead(threadId, 'commands', read) : read()
    }
    private async readThreadCommandState(threadId: string) {
        const entry = this.subscriptions.get(threadId)
        let snapshot: NativeRecord | null = null
        if (entry) {
            try {
                const attached = await entry.attached
                snapshot = entry.snapshot ?? settingsSnapshot(record(attached))
            } catch { /* A read never attaches or resumes a thread just to discover settings. */ }
        }
        const state = await this.withConnection(client => discoverThreadCommands(
            (method, params) => client.request(method, params), threadId, snapshot
        ))
        const current = this.subscriptions.get(threadId)
        const latest = current?.snapshot ?? (current === entry ? snapshot : null)
        state.collaborationMode = latest?.collaborationMode && typeof latest.collaborationMode === 'object'
            ? record(latest.collaborationMode) : null
        return state
    }
    async threadCommand(threadId: string, command: CodexThreadCommand, submission?: { input: NativeRecord[]; clientId: string }, clientId?: string) {
        if (command.command === 'recap') return this.recap(threadId, clientId)
        // Reads see preceding mutations without holding up subsequent commands.
        const previous = this.commandRuns.get(threadId) ?? Promise.resolve()
        const running = previous.catch(() => {}).then(() => executeThreadCommand(this, threadId, command, submission))
        if (command.command === 'usage' ||
            ((command.command === 'goal' || command.command === 'approve') && command.action === 'show')) {
            return running
        }
        this.commandRuns.set(threadId, running)
        try {
            return await running
        } finally {
            if (this.commandRuns.get(threadId) === running) this.commandRuns.delete(threadId)
        }
    }
    async settings(threadId: string, update: NativeRecord | ((current: NativeRecord) => NativeRecord)): Promise<NativeRecord> {
        const creating = this.subscriptions.get(threadId)
        const borrowed = creating?.creating === true
        const client = borrowed ? creating.client : this.connection()
        let timer: ReturnType<typeof setTimeout> | undefined
        let listener: ((event: NativeEvent) => void) | undefined
        try {
            const resumed = record(
                await (borrowed
                    ? creating.attached
                    : this.resumeThread(client, threadId))
            )
            const current = settingsSnapshot(resumed)
            const patch = { ...(typeof update === 'function' ? update(current) : update) }
            const checkEffort = !Object.hasOwn(patch, 'effort') && typeof current.effort === 'string'
            const checkFast = !Object.hasOwn(patch, 'serviceTier') && current.serviceTier === 'priority'
            if (typeof patch.model === 'string' && patch.model !== current.model && (checkEffort || checkFast)) {
                // A browser may have an old effort from another device. Migrate
                // only an incompatible current daemon effort, never its UI copy.
                let cursor: string | undefined
                do {
                    const page = record(await client.request('model/list', { includeHidden: true, ...(cursor ? { cursor } : {}) }))
                    const model = (Array.isArray(page.data) ? page.data : []).map(record)
                        .find(model => model.id === patch.model || model.model === patch.model)
                    if (model) {
                        const efforts = Array.isArray(model.supportedReasoningEfforts)
                            ? model.supportedReasoningEfforts.map(value => record(value).reasoningEffort) : []
                        if (checkEffort && efforts.length && !efforts.includes(current.effort) && typeof model.defaultReasoningEffort === 'string')
                            patch.effort = model.defaultReasoningEffort
                        if (checkFast && Array.isArray(model.serviceTiers) &&
                            !model.serviceTiers.some(tier => record(tier).id === 'priority')) patch.serviceTier = null
                        break
                    }
                    const next = text(page.nextCursor)
                    if (next === cursor) break
                    cursor = next
                } while (cursor)
            }
            if (settingsMatch(current, patch))
                return { applied: current }
            const applied = new Promise<NativeRecord>((resolve, reject) => {
                listener = (event) => {
                    const params = record(event.params),
                        settings = record(params.threadSettings)
                    if (
                        event.method === 'thread/settings/updated' &&
                        params.threadId === threadId &&
                        settingsMatch(settings, patch)
                    )
                        resolve(settings)
                    if (event.method === 'hapi/disconnected')
                        reject(new Error('Native settings confirmation disconnected'))
                }
                client.listeners.add(listener)
                timer = setTimeout(
                    () =>
                        reject(
                            new Error(
                                'Native settings update is not confirmed; refresh before retrying'
                            )
                        ),
                    15_000
                )
            })
            void applied.catch(() => {})
            await this.mutate(threadId, () => client.request('thread/settings/update', { ...patch, threadId }))
            const confirmed = await applied
            return { applied: confirmed }
        } finally {
            clearTimeout(timer)
            if (listener) client.listeners.delete(listener)
            if (!borrowed) client.close()
        }
    }
    async reply(threadId: string, id: string, response: { result?: unknown; error?: unknown }): Promise<NativeReplyResult> {
        const entry = this.subscriptions.get(threadId)
        if (!entry) throw new Error('Open the native thread to answer its pending request')
        return this.mutate(threadId, () => entry.client.reply(id, threadId, response))
    }
}
