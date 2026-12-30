import { describe, expect, test } from 'bun:test'
import { Hono } from 'hono'
import { NativeService, fallbackThread } from './service'
import type { NativeConnection, NativeEvent, NativeReplyResult } from './transport'
import { createCodexNativeRoutes } from '../web/routes/codexNative'
import type { WebAppEnv } from '../web/middleware/auth'

class FakeConnection {
    constructor(private readonly timeline?: string[]) {}
    async connect(): Promise<void> {}
    listeners = new Set<(event: NativeEvent) => void>()
    requests = new Map()
    calls: Array<{ method: string; params: unknown }> = []
    closed = false
    initialization = { userAgent: 'hapi-native/0.177.1 (Linux)' }
    latestStatus = 'completed'
    runtimeStatus = 'idle'
    itemsUnavailable = false
    queueEmpty = false
    queueSecondPage = false
    startFailure?: string
    steerFailure?: string
    queueDeleteFailure?: string
    nativeSettings = {
        approvalPolicy: { granular: { sandbox_approval: true, rules: false, skill_approval: true, request_permissions: true, mcp_elicitations: false } } as unknown,
        approvalsReviewer: 'auto_review',
        sandboxPolicy: { type: 'readOnly' },
    }
    async reply(_id: string, _threadId: string, _response: unknown): Promise<NativeReplyResult> {
        return { resolved: true, alreadyResolved: false }
    }
    async request(method: string, params: unknown): Promise<unknown> {
        this.timeline?.push(method)
        this.calls.push({ method, params })
        if (method === 'thread/start')
            return {
                model: 'model',
                reasoningEffort: 'low',
                thread: { id: 'thread', cwd: '/repo', status: { type: 'idle' }, turns: [] },
            }
        if (method === 'thread/items/list') {
            if (this.itemsUnavailable) throw new Error('thread/items/list is not supported yet')
            return {
                data: [
                    {
                        turnId: 't',
                        item: { id: 'i', type: 'agentMessage', text: 'latest' },
                        startedAtMs: 123,
                    },
                ],
                nextCursor: 'older',
                backwardsCursor: 'newer',
            }
        }
        if (method === 'thread/resume')
            return {
                ...this.nativeSettings,
                model: 'model',
                reasoningEffort: 'low',
                thread: { id: 'thread', turns: [], status: { type: 'idle' } },
            }
        if (method === 'thread/settings/update') {
            Object.assign(this.nativeSettings, params)
            this.emit({
                method: 'thread/settings/updated',
                params: { threadId: 'thread', threadSettings: { ...this.nativeSettings, ...params as object,
                    ...((params as { serviceTier?: string | null }).serviceTier === null ? { serviceTier: 'default' } : {}) } },
            })
            return {}
        }
        if (method === 'thread/queue/add') return { queuedSubmission: { id: 'queued' } }
        if (method === 'thread/queue/list') {
            if (this.queueSecondPage && !(params as { cursor?: string }).cursor)
                return { data: [{ id: 'other' }], nextCursor: 'queue-page-2' }
            return { data: this.queueEmpty ? [] : [{ id: 'queued', clientUserMessageId: 'original-message',
                input: [{ type: 'text', text: 'original input', text_elements: [] }, { type: 'localImage', path: '/repo/image.png' }] }] }
        }
        if (method === 'turn/steer') {
            if (this.steerFailure) throw new Error(this.steerFailure)
            return { turnId: 'active-turn' }
        }
        if (method === 'thread/queue/delete') {
            if (this.queueDeleteFailure) throw new Error(this.queueDeleteFailure)
            return { deleted: true }
        }
        if (method === 'thread/queue/start' && this.startFailure) throw new Error(this.startFailure)
        if (method === 'thread/turns/list')
            return { data: [{ id: 'turn', status: this.latestStatus, items: [] }] }
        if (method === 'thread/read')
            return { thread: { id: 'thread', status: { type: this.runtimeStatus } } }
        return { data: [] }
    }
    emit(event: NativeEvent) {
        for (const listener of this.listeners) listener(event)
    }
    close() {
        this.closed = true
        this.emit({ method: 'hapi/disconnected' })
        this.listeners.clear()
    }
}
function fixture(setup?: (client: FakeConnection) => void) {
    const clients: FakeConnection[] = []
    const timeline: string[] = []
    const service = new NativeService(
        { endpoint: 'unix:///existing.sock', namespace: 'owner' },
        () => {
            const client = new FakeConnection(timeline)
            setup?.(client)
            clients.push(client)
            return client as unknown as NativeConnection
        }
    )
    return { service, clients, timeline }
}
function routes(service: NativeService, namespace: string) {
    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => {
        c.set('namespace', namespace)
        return next()
    })
    app.route('/api', createCodexNativeRoutes(service))
    return app
}

test('parallel native reads share initialization and route out-of-order replies only within one service', async () => {
    const initialized: string[] = []
    const server = Bun.serve<{ auth: string; held?: number }>({
        hostname: '127.0.0.1', port: 0,
        fetch(request, server) {
            if (server.upgrade(request, { data: { auth: request.headers.get('authorization') ?? '' } })) return
            return new Response(null, { status: 400 })
        },
        websocket: {
            message(socket, data) {
                const { id, method, params } = JSON.parse(String(data))
                if (method === 'initialized') return
                if (method === 'initialize') initialized.push(socket.data.auth)
                if (params?.path === '/missing') {
                    socket.send(JSON.stringify({ id, error: { code: -32000, message: 'missing file' } }))
                    return
                }
                if (params?.threadId === 'first') {
                    socket.data.held = id
                    return
                }
                socket.send(JSON.stringify({ id, result: { owner: socket.data.auth, thread: params?.threadId } }))
                if (socket.data.held !== undefined) {
                    socket.send(JSON.stringify({ id: socket.data.held, result: { thread: 'first' } }))
                    socket.data.held = undefined
                }
            }
        }
    })
    const endpoint = `ws://127.0.0.1:${server.port}`
    const a = new NativeService({ endpoint, namespace: 'a', token: 'a' })
    const b = new NativeService({ endpoint, namespace: 'b', token: 'b' })
    try {
        const ids = ['first', ...Array.from({ length: 63 }, (_, index) => String(index))]
        const batch = Promise.all(ids.map(id => a.readThread(id)))
        await expect(a.readThread('overflow')).rejects.toThrow('request limit')
        expect(await batch).toEqual(ids.map(thread => thread === 'first' ? { thread } : { owner: 'Bearer a', thread }))
        await expect(a.call('fs/getMetadata', { path: '/missing' })).rejects.toThrow('missing file')
        expect(await a.call('fs/getMetadata', { path: '/file' })).toEqual({ owner: 'Bearer a' })
        expect(await b.readThread('second')).toEqual({ owner: 'Bearer b', thread: 'second' })
        expect(initialized).toEqual(['Bearer a', 'Bearer b'])
    } finally {
        a.dispose()
        b.dispose()
        server.stop(true)
    }
})

test('only overlapping display reads with the same service, thread and page share a request', async () => {
    const { service, timeline } = fixture()
    const other = fixture()
    const page = { limit: 16, sortDirection: 'desc' }
    try {
        await Promise.all([
            service.items('a', page, 'shared'),
            service.items('a', { sortDirection: 'desc', limit: 16 }, 'shared'),
            service.items('a', { ...page, cursor: 'older' }, 'shared'),
            service.items('b', page, 'shared'),
            service.items('a', page), // Submission evidence must be independent.
            other.service.items('a', page, 'shared'),
        ])
        expect(timeline).toEqual(Array(4).fill('thread/items/list'))
        expect(other.timeline).toEqual(['thread/items/list'])
        await service.items('a', page, 'shared')
        expect(timeline).toHaveLength(5)

        const refresh = () => Promise.all([service.turnControlState('a'), service.threadCommandState('a', 'shared')])
        await Promise.all([refresh(), refresh()])
        expect(timeline.slice(5).sort()).toEqual([
            'collaborationMode/list', 'experimentalFeature/list', 'thread/read', 'thread/turns/list',
        ])
    } finally {
        service.dispose()
        other.service.dispose()
    }
})

test('display metadata and active turn share a reader and snapshot while control reads remain fresh', async () => {
    const { service, timeline, clients } = fixture(client => { client.latestStatus = 'interrupted' })
    try {
        const [detail, control] = await Promise.all([
            service.readThread('thread', 'shared'),
            service.turnControlState('thread'),
            service.readThread('thread'),
        ])
        expect(detail).toMatchObject({ thread: { status: { type: 'idle' } } })
        expect(control).toEqual({ activeTurn: null, interruptedTurnId: 'turn' })
        expect(timeline).toEqual(['thread/read', 'thread/read', 'thread/turns/list'])
        expect(clients).toHaveLength(1)
    } finally {
        service.dispose()
    }
})

test('events and writes detach pending reads, and old failures cannot evict a newer request', async () => {
    const reads: ReturnType<typeof Promise.withResolvers<unknown>>[] = []
    const { service, clients, timeline } = fixture(client => {
        const request = client.request.bind(client)
        client.request = (method, params) => {
            if (method !== 'thread/read') return request(method, params)
            const next = Promise.withResolvers<unknown>()
            reads.push(next)
            return next.promise
        }
    })
    const read = () => service.readThread('a', 'shared')
    try {
        const first = read()
        clients[0].emit({ method: 'turn/started', params: { threadId: 'a' } })
        const second = read()
        reads[0].reject(new Error('read failed'))
        await expect(first).rejects.toThrow('read failed')
        const joined = read()
        const write = () => service.control('a', 'turn/interrupt', { turnId: 't' })
        const writes = Promise.all([write(), write()])
        const during = read()
        await writes
        const after = read()
        expect(timeline).toEqual(['turn/interrupt', 'turn/interrupt'])
        expect(reads).toHaveLength(4)
        reads.forEach((read, index) => read.resolve(index))
        expect(await Promise.all([second, joined, during, after])).toEqual([1, 1, 2, 3])
    } finally {
        service.dispose()
    }
})

test('a broadcast auth request drains existing reads without answering or reusing the old connection', async () => {
    let replies = 0
    const { service, clients } = fixture(client => {
        client.reply = async () => { replies++; return { resolved: true, alreadyResolved: false } }
    })
    try {
        const pending = Array.from({ length: 63 }, (_, i) => service.readThread(String(i)))
        const reader = clients[0]
        reader.emit({ method: 'hapi/request', params: { id: 7, method: 'account/chatgptAuthTokens/refresh' } })
        expect(reader.closed).toBe(false)
        const next = service.readThread('c')
        expect(clients).toHaveLength(2)
        await expect(service.readThread('overflow')).rejects.toThrow('request limit')
        await Promise.all([...pending, next])
        expect(reader.closed).toBe(true)
        await service.readThread('d')
        expect(clients[1].calls).toHaveLength(2)
        expect(replies).toBe(0)
    } finally {
        service.dispose()
    }
})

test('unexpected requests retire only the idle reader and failed writes are never replayed', async () => {
    const { service, clients } = fixture(client => { client.steerFailure = 'unknown outcome' })
    const release = await service.subscribe('live', () => {})
    try {
        await service.readThread('other')
        clients[1].emit({ method: 'hapi/request', params: { id: 1, method: 'item/commandExecution/requestApproval' } })
        expect(clients[1].closed).toBe(true)
        await service.readThread('other')
        await expect(service.control('live', 'turn/steer', {})).rejects.toThrow('unknown outcome')
        await service.readThread('other')
        expect(clients.map(client => client.calls.map(call => call.method))).toEqual([
            ['thread/resume'], ['thread/read'], ['thread/read', 'thread/read'], ['turn/steer'],
        ])
        expect(clients.map(client => client.closed)).toEqual([false, true, false, true])
    } finally {
        release()
        service.dispose()
    }
    expect(clients.every(client => client.closed)).toBe(true)
})

test('the reply HTTP response waits for native resolution', async () => {
    let received!: () => void, resolve!: () => void
    const sent = new Promise<void>(done => { received = done })
    const confirmation = new Promise<void>(done => { resolve = done })
    const { service } = fixture(client => {
        client.reply = async () => { received(); await confirmation; return { resolved: true, alreadyResolved: false } }
    })
    const release = await service.subscribe('thread', () => {})
    try {
        let completed = false
        const response = Promise.resolve(routes(service, 'owner').request('/api/codex-native/threads/thread/requests/42', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ result: { answers: {} } }),
        })).then(value => { completed = true; return value })
        await sent
        expect(completed).toBe(false)
        resolve()
        const result = await response
        expect(result.status).toBe(200)
        expect(await result.json()).toEqual({ resolved: true, alreadyResolved: false })
    } finally { release(); service.dispose() }
})
describe('native bridge boundaries', () => {
    test('a large frame and the following delta reach the same HTTP subscription', async () => {
        const { service, clients } = fixture()
        const response = await routes(service, 'owner').request('/api/codex-native/threads/thread/events')
        const reader = response.body!.getReader()
        const frame = async () => JSON.parse(new TextDecoder().decode((await reader.read()).value).slice(6))
        try {
            expect((await frame()).method).toBe('hapi/ready')
            const delta = '字'.repeat(100_000)
            for (const text of [delta, 'next']) clients[0].emit({ method: 'item/agentMessage/delta',
                params: { threadId: 'thread', turnId: 'turn', itemId: 'output', delta: text } })
            expect((await frame()).params.delta).toBe(delta)
            expect((await frame()).params.delta).toBe('next')
        } finally { await reader.cancel(); service.dispose() }
    })
    test('concurrent and repeated messages POSTs dispatch one input per client ID for queue and steer', async () => {
        const { service, clients } = fixture()
        const app = routes(service, 'owner')
        const submit = (clientId: string, expectedTurnId?: string) =>
            app.request('/api/codex-native/threads/thread/messages', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ text: 'same text', clientId, expectedTurnId }),
            })
        for (const [id, target] of [['queued-id', undefined], ['steered-id', 'active-turn']] as const) {
            const concurrent = await Promise.all([submit(id, target), submit(id, target)])
            expect(concurrent.map(r => r.status)).toEqual([200, 200])
            expect((await submit(id, target)).status).toBe(200)
        }
        const writes = clients.flatMap(c => c.calls).filter(c => c.method === 'thread/queue/add' || c.method === 'turn/steer')
        expect(writes.map(c => c.method)).toEqual(['thread/queue/add', 'turn/steer'])
        expect(clients.flatMap(c => c.calls).filter(c => c.method === 'thread/items/list')).toHaveLength(1)
        expect(clients.flatMap(c => c.calls).filter(c => c.method === 'thread/queue/list')).toHaveLength(1)
    })
    test('reopening a Desktop session whose daemon unloaded it never sends a cold resume', async () => {
        const { service, clients } = fixture()
        service.setDesktopAccess(async () => true)
        await expect(service.subscribe('thread', () => {})).rejects.toThrow('not loaded')
        expect(clients.flatMap(client => client.calls.map(call => call.method))).toEqual(['thread/loaded/list'])
        expect(clients[0].closed).toBe(true)
    })
    test('steers the original queued input and identity before deleting it', async () => {
        const { service, clients } = fixture(client => { client.queueSecondPage = true })
        const response = await routes(service, 'owner').request('/api/codex-native/threads/thread/queue/steer', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ queuedSubmissionId: 'queued', expectedTurnId: 'active-turn' }),
        })
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ accepted: true, turnId: 'active-turn' })
        expect(clients.flatMap(client => client.calls)).toEqual([
            { method: 'thread/queue/list', params: { threadId: 'thread', limit: 100, cursor: undefined } },
            { method: 'thread/queue/list', params: { threadId: 'thread', limit: 100, cursor: 'queue-page-2' } },
            { method: 'thread/items/list', params: { threadId: 'thread', limit: 16, sortDirection: 'desc' } },
            { method: 'turn/steer', params: { threadId: 'thread', expectedTurnId: 'active-turn', clientUserMessageId: 'original-message',
                input: [{ type: 'text', text: 'original input', text_elements: [] }, { type: 'localImage', path: '/repo/image.png' }] } },
            { method: 'thread/queue/delete', params: { threadId: 'thread', queuedSubmissionId: 'queued' } },
        ])
        expect((await routes(service, 'other').request('/api/codex-native/threads/thread/queue/steer', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ queuedSubmissionId: 'queued', expectedTurnId: 'active-turn' }),
        })).status).toBe(404)
    })
    test('retains the queued message when the daemon rejects the active-turn steer', async () => {
        const { service, clients } = fixture(client => { client.steerFailure = 'expected turn is no longer active' })
        const response = await routes(service, 'owner').request('/api/codex-native/threads/thread/queue/steer', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ queuedSubmissionId: 'queued', expectedTurnId: 'old-turn' }),
        })
        expect(response.status).toBe(502)
        expect(await response.json()).toEqual({ error: 'expected turn is no longer active' })
        expect(clients.flatMap(client => client.calls).map(call => call.method)).toEqual(['thread/queue/list', 'thread/items/list', 'turn/steer'])
    })
    test('reports accepted delivery separately from a later queue cleanup failure', async () => {
        const { service, clients } = fixture(client => { client.queueDeleteFailure = 'queue cleanup disconnected' })
        const app = routes(service, 'owner')
        const request = () => app.request('/api/codex-native/threads/thread/queue/steer', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ queuedSubmissionId: 'queued', expectedTurnId: 'active-turn' }),
        })
        const response = await request()
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ accepted: true, turnId: 'active-turn', cleanupError: 'queue cleanup disconnected' })
        await request()
        expect(clients.flatMap(client => client.calls).filter(call => call.method === 'turn/steer')
            .map(call => (call.params as { clientUserMessageId: string }).clientUserMessageId)).toEqual(['original-message'])
    })
    test('reads and cancels the daemon queue directly with namespace isolation', async () => {
        const { service, clients } = fixture()
        const app = routes(service, 'owner')
        expect((await app.request('/api/codex-native/threads/thread/queue?cursor=page-two&limit=100')).status).toBe(200)
        expect(clients[0].calls).toEqual([{ method: 'thread/queue/list', params: { threadId: 'thread', cursor: 'page-two', limit: 100 } }])
        const response = await app.request('/api/codex-native/threads/thread/queue/delete', { method: 'POST',
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ queuedSubmissionId: 'native-queued-id' }) })
        expect(response.status).toBe(200)
        expect(clients[1].calls).toEqual([{ method: 'thread/queue/delete', params: { threadId: 'thread', queuedSubmissionId: 'native-queued-id' } }])
        expect((await routes(service, 'other').request('/api/codex-native/threads/thread/queue')).status).toBe(404)
    })
    test('Windows exact membership skips Git and optional Git timeout preserves known membership', async () => {
        const state = { 'local-projects': { p: { id: 'p', name: 'Project', rootPaths: ['C:/Repo'] } }, 'projectless-thread-ids': ['manual'] }
        for (const unresolved of [false, true]) {
            const calls: string[] = []
            const service = new NativeService({ endpoint: 'ws://windows', desktopHostId: 'local' })
            service.desktop = async () => ({ state, projects: [{ id: 'p', name: 'Project', path: 'C:/Repo' }], membership: 'desktop' })
            service.call = async (method) => {
                calls.push(method)
                if (method === 'command/exec') {
                    await new Promise((resolve) => setTimeout(resolve, 25))
                    throw new Error('Native directory operation timed out')
                }
                return { data: [
                    { id: 'known', source: 'vscode', cwd: 'c:/repo' },
                    { id: 'manual', source: 'vscode', cwd: 'C:/Unrelated' },
                    { id: 'child', source: 'vscode', cwd: 'C:/Child', parentThreadId: 'parent' },
                    ...(unresolved ? [{ id: 'unknown', source: 'vscode', cwd: 'C:/Unknown' }] : []),
                ] }
            }
            const result = await service.catalog({ limit: 20, deadline: Date.now() + 20 })
            expect((result.data as Array<{ id: string }>).map((thread) => thread.id)).toEqual(['known'])
            expect(calls.filter((method) => method === 'command/exec')).toHaveLength(unresolved ? 2 : 0)
        }
    })
    test('interrupted queue reconciliation handles consumed input without hiding real start failures or replaying acceptance', async () => {
        for (const scenario of [
            { runtime: 'active', empty: false, failure: undefined, starts: 0, error: undefined },
            { runtime: 'idle', empty: true, failure: undefined, starts: 0, error: undefined },
            {
                runtime: 'idle',
                empty: false,
                failure: 'queue is empty',
                starts: 1,
                error: undefined,
            },
            {
                runtime: 'idle',
                empty: false,
                failure: 'Native execution denied',
                starts: 1,
                error: 'Native execution denied',
            },
        ]) {
            const clients: FakeConnection[] = []
            const service = new NativeService(
                { endpoint: 'unix:///existing', namespace: 'owner' },
                () => {
                    const client = new FakeConnection()
                    client.latestStatus = 'interrupted'
                    client.runtimeStatus = scenario.runtime
                    client.queueEmpty = scenario.empty
                    client.startFailure = scenario.failure
                    clients.push(client)
                    return client as unknown as NativeConnection
                }
            )
            const response = await routes(service, 'owner').request(
                '/api/codex-native/threads/thread/messages',
                {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ text: 'hello', clientId: 'stable' }),
                }
            )
            const body = (await response.json()) as { accepted: boolean; startError?: string }
            expect(body.accepted).toBe(true)
            expect(body.startError).toBe(scenario.error)
            const calls = clients.flatMap((client) => client.calls)
            expect(calls.filter((call) => call.method === 'thread/queue/add')).toHaveLength(1)
            expect(calls.filter((call) => call.method === 'thread/queue/start')).toHaveLength(
                scenario.starts
            )
        }
    })
    test('directory deadline closes its initializing connection without releasing an active thread subscription', async () => {
        const clients: FakeConnection[] = []
        let rejectConnect: ((error: Error) => void) | undefined
        const service = new NativeService(
            { endpoint: 'unix:///existing', namespace: 'owner' },
            () => {
                const client = new FakeConnection()
                if (clients.length) {
                    client.connect = () =>
                        new Promise<void>((_, reject) => {
                            rejectConnect = reject
                        })
                    const close = client.close.bind(client)
                    client.close = () => {
                        close()
                        rejectConnect?.(new Error('Native directory operation timed out'))
                    }
                }
                clients.push(client)
                return client as unknown as NativeConnection
            }
        )
        const release = await service.subscribe('thread', () => {})
        await expect(service.call('thread/list', { limit: 1 }, Date.now() + 20)).rejects.toThrow(
            'timed out'
        )
        expect(clients[1].closed).toBe(true)
        expect(clients[0].closed).toBe(false)
        expect(clients[1].calls).toEqual([])
        release()
        service.dispose()
    })
    test('unauthorized namespace cannot read or attach native threads', async () => {
        const { service, clients } = fixture(),
            app = routes(service, 'other')
        expect((await app.request('/api/codex-native/threads/thread/items')).status).toBe(404)
        expect(await (await app.request('/api/codex-native/status')).json()).toMatchObject({
            enabled: false,
        })
        expect(clients).toHaveLength(0)
    })
    test('native item pagination preserves cursors/timestamps and never resumes a thread', async () => {
        const { service, clients } = fixture()
        const response = await routes(service, 'owner').request(
            '/api/codex-native/threads/thread/items?limit=500&cursor=opaque'
        )
        expect(await response.json()).toMatchObject({
            nextCursor: 'older',
            backwardsCursor: 'newer',
            data: [{ startedAtMs: 123 }],
        })
        expect(clients[0].calls).toEqual([
            {
                method: 'thread/items/list',
                params: { threadId: 'thread', cursor: 'opaque', limit: 100, sortDirection: 'desc' },
            },
        ])
        expect(clients[0].closed).toBe(true)
    })
    test('only opted-in successful commands are excerpted and exact reads keep the full result', async () => {
        const stdout = 'x'.repeat(767) + '🦊' + 'y'.repeat(4000) + '🦊' + 'z'.repeat(255)
        const item = { id: 'cmd', type: 'commandExecution', command: 'ls', exitCode: 0, aggregatedOutput: stdout, stderr: 'warning' }
        const entry = { turnId: 'turn', item }
        const failed = { turnId: 'turn', item: { ...item, id: 'failed', exitCode: 1 } }
        const read = { id: 'read', type: 'mcpToolCall', server: 'fastctx', tool: 'inspect_local_file', status: 'completed',
            result: { content: [], structuredContent: { files: [{ path: 'a', text: stdout }] } } }
        const other = { turnId: 'turn', item: { ...read, server: 'other', id: 'other' } }
        const page = { data: [entry, failed, { turnId: 'turn', item: read }, other], nextCursor: 'next' }
        const { service } = fixture(client => {
            client.request = async method => method === 'thread/items/list' ? page : { data: [entry] }
        })
        const app = routes(service, 'owner')
        const url = '/api/codex-native/threads/thread/items'
        expect(await (await app.request(url + '?output=preview')).json()).toEqual({
            nextCursor: 'next', data: [{ turnId: 'turn', item: {
                ...item, aggregatedOutput: 'x'.repeat(767) + '\n…\n' + 'z'.repeat(255),
                historyOutput: { source: 'native', turnId: 'turn', itemId: 'cmd' },
            } }, failed, { turnId: 'turn', item: {
                ...read, historyOutput: { source: 'native', turnId: 'turn', itemId: 'read' },
                result: { content: [], structuredContent: { files: [{ path: 'a', text: 'x'.repeat(767) + '\n…\n' + 'z'.repeat(255) }] } },
            } }, other],
        })
        expect(await (await app.request(url)).json()).toEqual(page)
        expect(await (await app.request(url + '/cmd?turnId=turn')).json()).toMatchObject({ entry: { item: { aggregatedOutput: stdout } } })
    })
    test('model changes preserve supported settings and clear a tier the new model cannot use', async () => {
        for (const effort of ['high', 'ultra']) {
            const { service, clients } = fixture(client => {
                const request = client.request.bind(client)
                client.request = async (method, params) => {
                    if (method === 'model/list') return { data: [{ id: 'target', serviceTiers: [],
                        supportedReasoningEfforts: [{ reasoningEffort: 'high' }, { reasoningEffort: 'medium' }],
                        defaultReasoningEffort: 'medium' }] }
                    const result = await request(method, params)
                    return method === 'thread/resume' ? { ...result as object, effort, serviceTier: 'priority' } : result
                }
            })
            await service.settings('thread', { model: 'target' })
            expect(clients[0].calls.find(call => call.method === 'thread/settings/update')?.params)
                .toEqual({ threadId: 'thread', model: 'target', serviceTier: null, ...(effort === 'ultra' ? { effort: 'medium' } : {}) })
            service.dispose()
        }
    })

    test('replays only unfinished text including the part sent without a viewer', async () => {
        const { service, clients } = fixture()
        const release = await service.subscribe('thread', () => {})
        const params = { threadId: 'thread', turnId: 't' }
        const item = { type: 'agentMessage', id: 'a', phase: 'final_answer', text: 'start' }
        clients[0].emit({ method: 'item/started', params: { ...params, item } })
        release()
        const delta = { method: 'item/agentMessage/delta', params: { ...params, itemId: 'a', delta: ' more' } }
        clients[0].emit(delta)
        const events: NativeEvent[] = []
        const close = await service.subscribe('thread', event => events.push(event))
        clients[0].emit(delta)
        expect(events[0]).toMatchObject({ method: 'item/started', params: { ...params, item: { ...item, text: 'start more' } } })
        expect(events.at(-1)).toEqual(delta)
        clients[0].emit({ method: 'item/completed', params: { ...params, item } })
        close()
        const done: NativeEvent[] = []
        const finish = await service.subscribe('thread', event => done.push(event))
        expect(done.map(event => event.method)).toEqual(['hapi/ready'])
        finish()
        service.dispose()
    })

    test('reentry publishes current settings instead of the original attach defaults', async () => {
        const { service, clients } = fixture()
        const release = await service.subscribe('thread', () => {})
        clients[0].emit({ method: 'thread/settings/updated', params: {
            threadId: 'thread', threadSettings: { model: 'current-model', effort: 'high' },
        } })
        const events: NativeEvent[] = []
        const releaseNext = await service.subscribe('thread', event => events.push(event))
        expect(events[0]).toMatchObject({ method: 'hapi/ready', params: {
            threadSettings: { model: 'current-model', effort: 'high' },
        } })
        clients[0].emit({ method: 'thread/settings/updated', params: {
            threadId: 'thread', threadSettings: { effort: null },
        } })
        const resetEvents: NativeEvent[] = []
        const releaseReset = await service.subscribe('thread', event => resetEvents.push(event))
        expect(resetEvents[0]).toMatchObject({ method: 'hapi/ready', params: {
            threadSettings: { model: 'current-model', effort: null },
        } })
        releaseReset()
        releaseNext()
        release()
        service.dispose()
    })

    test('visible subscriptions attach with no turns, isolate events, and replace failed connections', async () => {
        const { service, clients } = fixture(),
            events: NativeEvent[] = []
        const release = await service.subscribe('thread', (event) => events.push(event))
        expect(clients[0].calls).toEqual([
            { method: 'thread/resume', params: { threadId: 'thread', excludeTurns: true } },
        ])
        clients[0].emit({ method: 'item/started', params: { threadId: 'sibling' } })
        expect(events).toHaveLength(1)
        const tokenUsage = { last: { totalTokens: 1200 }, modelContextWindow: 200000 }
        clients[0].emit({ method: 'thread/tokenUsage/updated', params: { threadId: 'thread', tokenUsage } })
        clients[0].emit({ method: 'thread/closed', params: { threadId: 'thread' } })
        expect(events.at(-1)?.method).toBe('hapi/disconnected')
        const releaseNew = await service.subscribe('thread', event => events.push(event))
        expect(events.at(-1)).toMatchObject({ method: 'hapi/ready', params: { tokenUsage } })
        expect(clients).toHaveLength(2)
        release()
        releaseNew()
        clients[1].close()
    })
    test('fallback excludes ambiguous agent-started and background sources', () => {
        expect(fallbackThread({ source: 'vscode', threadSource: 'agent_created_thread' })).toBe(
            false
        )
        expect(fallbackThread({ source: 'exec' })).toBe(false)
        expect(fallbackThread({ source: 'vscode', parentThreadId: 'p' })).toBe(false)
        expect(fallbackThread({ source: 'vscode' })).toBe(true)
    })
    test('same settings confirm from native snapshot without waiting for a suppressed notification', async () => {
        const { service, clients } = fixture()
        expect(await service.settings('thread', { model: 'model', effort: 'low' })).toMatchObject({
            applied: { model: 'model', effort: 'low' },
        })
        expect(clients[0].calls.map((c) => c.method)).toEqual(['thread/resume'])
        expect(await service.settings('thread', { effort: 'medium' })).toMatchObject({
            applied: { effort: 'medium' },
        })
        expect(clients[1].calls.map((c) => c.method)).toEqual([
            'thread/resume',
            'thread/settings/update',
        ])
    })
    test('native approval controls preserve custom policy and sandbox while routing review separately', async () => {
        const { service, clients } = fixture()
        const response = await routes(service, 'owner').request('/api/codex-native/threads/thread/settings', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ approvalsReviewer: 'user' }),
        })
        expect(response.status).toBe(200)
        expect(await response.json()).toMatchObject({ applied: {
            approvalsReviewer: 'user', approvalPolicy: { granular: { sandbox_approval: true } },
            sandboxPolicy: { type: 'readOnly' },
        } })
        expect(clients[0].calls.at(-1)).toEqual({
            method: 'thread/settings/update', params: { threadId: 'thread', approvalsReviewer: 'user' },
        })
        expect(await service.settings('thread', { approvalsReviewer: 'auto_review' })).toMatchObject({ applied: { approvalsReviewer: 'auto_review' } })
        expect(clients[1].calls.map(call => call.method)).toEqual(['thread/resume'])
        for (const patch of [
            { approvalPolicy: 'on-failure' }, { approvalsReviewer: 'automatic' },
            { sandboxPolicy: { type: 'dangerFullAccess' } },
        ]) {
            const invalid = await routes(service, 'owner').request('/api/codex-native/threads/thread/settings', {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch),
            })
            expect(invalid.status).toBe(400)
        }
        expect(clients).toHaveLength(2)
    })
    test('explicit empty thread creation retains its native owner for settings and viewing without a second resume', async () => {
        const { service, clients } = fixture()
        await service.startThread({ cwd: '/repo', model: 'model' })
        expect(await service.settings('thread', { effort: 'medium' })).toMatchObject({
            applied: { effort: 'medium' },
        })
        expect(await service.settings('thread', { effort: 'medium' })).toMatchObject({
            applied: { effort: 'medium' },
        })
        const release = await service.subscribe('thread', () => {})
        expect(clients).toHaveLength(1)
        expect(clients[0].calls.map((c) => c.method)).toEqual([
            'thread/start',
            'thread/settings/update',
        ])
        expect(clients[0].closed).toBe(false)
        clients[0].itemsUnavailable = true
        // The history request uses a disposable connection, while only a native
        // creating owner can establish that an unmaterialized thread is empty.
        const originalCall = service.control.bind(service)
        service.control = async (id, method, params) =>
            method === 'thread/items/list'
                ? clients[0].request(method, params)
                : originalCall(id, method, params)
        expect(await service.items('thread', { limit: 50 })).toEqual({
            data: [],
            nextCursor: null,
            backwardsCursor: null,
        })
        clients[0].emit({ method: 'turn/started', params: { threadId: 'thread' } })
        await expect(service.items('thread', { limit: 50 })).rejects.toThrow('not supported yet')
        release()
        clients[0].close()
    })
    test('ordinary queued input relies on native automatic scheduling without a racy explicit start', async () => {
        const { service, clients, timeline } = fixture()
        const response = await routes(service, 'owner').request(
            '/api/codex-native/threads/thread/messages',
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ text: 'hello', clientId: 'stable' }),
            }
        )
        expect(await response.json()).toMatchObject({
            queuedSubmission: { id: 'queued' },
            accepted: true,
        })
        // The same reader handles metadata both before and after the queue write.
        expect(clients).toHaveLength(3)
        expect(timeline).toEqual([
            'thread/items/list',
            'thread/queue/list',
            'thread/queue/add',
            'thread/read',
            'thread/turns/list',
        ])
    })
    test('queued input wakes an unloaded thread even if a cached subscription outlived it', async () => {
        for (const cached of [false, true]) {
            const { service, clients } = fixture(client => { client.runtimeStatus = 'notLoaded' })
            const release = cached ? await service.subscribe('thread', () => {}) : undefined
            const response = await routes(service, 'owner').request('/api/codex-native/threads/thread/messages', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ text: 'hello', clientId: 'stable' }),
            })
            expect(await response.json()).toEqual({ queuedSubmission: { id: 'queued' }, accepted: true })
            const methods = clients.flatMap(client => client.calls.map(call => call.method))
            expect(methods.filter(method => method === 'thread/resume')).toHaveLength(cached ? 2 : 1)
            expect(methods).not.toContain('thread/queue/start')
            release?.()
            service.dispose()
        }
    })
    test('interrupted native queue starts without an ID that may already have drained', async () => {
        const clients: FakeConnection[] = []
        const service = new NativeService(
            { endpoint: 'unix:///existing', namespace: 'owner' },
            () => {
                const client = new FakeConnection()
                client.latestStatus = 'interrupted'
                clients.push(client)
                return client as unknown as NativeConnection
            }
        )
        const response = await routes(service, 'owner').request(
            '/api/codex-native/threads/thread/messages',
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ text: 'hello', clientId: 'stable' }),
            }
        )
        expect(response.status).toBe(200)
        expect(
            clients.flatMap((c) => c.calls).find((c) => c.method === 'thread/queue/start')?.params
        ).toEqual({ threadId: 'thread' })
    })
    test('continues only the latest interruption with empty input and no competing queue', async () => {
        const client = new FakeConnection()
        client.latestStatus = 'interrupted'
        const app = routes(new NativeService({ endpoint: 'unix:///existing', namespace: 'owner' },
            () => client as unknown as NativeConnection), 'owner')
        const path = '/api/codex-native/threads/thread/'
        const resume = (turnId: string) => app.request(path + 'continue', { method: 'POST', body: JSON.stringify({ turnId }) })
        expect(await (await app.request(path + 'active-turn')).json()).toEqual({ activeTurn: null, interruptedTurnId: 'turn' })
        expect((await resume('turn')).status).toBe(409)
        client.queueEmpty = true
        expect((await resume('old')).status).toBe(409)
        expect((await resume('turn')).status).toBe(200)
        client.runtimeStatus = 'active'
        expect((await resume('turn')).status).toBe(409)
        expect(client.calls.filter(c => c.method === 'turn/start')).toEqual([
            { method: 'turn/start', params: { threadId: 'thread', input: [], turnTrigger: 'resume_interrupted_task' } },
        ])
    })
    test('idle runtime overrides a stale persisted in-progress turn for active forms and interrupt', async () => {
        const clients: FakeConnection[] = []
        const service = new NativeService(
            { endpoint: 'unix:///existing', namespace: 'owner' },
            () => {
                const client = new FakeConnection()
                client.latestStatus = 'inProgress'
                clients.push(client)
                return client as unknown as NativeConnection
            }
        )
        const app = routes(service, 'owner')
        expect(
            await (await app.request('/api/codex-native/threads/thread/active-turn')).json()
        ).toEqual({ activeTurn: null })
        const interrupt = await app.request('/api/codex-native/threads/thread/interrupt', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
        })
        expect(interrupt.status).toBe(409)
        expect(clients.flatMap((c) => c.calls).some((c) => c.method === 'turn/interrupt')).toBe(
            false
        )
    })
})
