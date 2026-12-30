import { expect, it, vi } from 'vitest'
import { ApiClient } from '@/api/client'
import { parseNativeQuestionReply } from '@/lib/nativeQuestionReply'
import { createNativeSessionApiAdapter } from './nativeSessionApiAdapter'
import { projectNativeItems } from './projectNativeItems'
import { createQuestionDismissals } from './questionDismissals'
import type { NativeRequest } from './types'

it('sends only the chosen model when its cached effort is stale', async () => {
    const client = {
        getCodexNativeModels: vi.fn().mockResolvedValue({ data: [{ id: 'target', defaultReasoningEffort: 'medium',
            supportedReasoningEfforts: [{ reasoningEffort: 'high' }, { reasoningEffort: 'medium' }] }] }),
        codexNativeAction: vi.fn().mockResolvedValue({ applied: { model: 'target', effort: 'high' } }),
    }
    const applySettings = vi.fn()
    const adapter = createNativeSessionApiAdapter(client as unknown as ApiClient, {
        sessionId: 'session', threadId: 'thread', setSettingsError: vi.fn(),
        getState: () => ({ model: 'old', projectedRequests: {},
            thread: { requests: [], detail: {}, refreshDetail: vi.fn(), applySettings } }),
    })
    await adapter.setModel('session', 'target')
    expect(client.codexNativeAction).toHaveBeenCalledWith('thread', 'settings', { model: 'target' })
    expect(applySettings).toHaveBeenCalledWith({ model: 'target', effort: 'high' })
})

it('leaves approval settings unchanged when the daemon rejects them', async () => {
    const failure = new Error('Settings rejected')
    const applySettings = vi.fn()
    const setSettingsError = vi.fn()
    const adapter = createNativeSessionApiAdapter({ codexNativeAction: vi.fn().mockRejectedValue(failure) } as unknown as ApiClient, {
        sessionId: 'session', threadId: 'thread', setSettingsError,
        getState: () => ({ model: null, projectedRequests: {},
            thread: { requests: [], detail: {}, refreshDetail: vi.fn(), applySettings } }),
    })
    await expect(adapter.setNativeApprovalSettings({ approvalsReviewer: 'auto_review' })).rejects.toThrow(failure.message)
    expect(setSettingsError).toHaveBeenLastCalledWith(failure.message)
    expect(applySettings).not.toHaveBeenCalled()
})

it('checks current pending requests through a previously captured approval handler', async () => {
    const codexNativeAction = vi.fn().mockResolvedValue({})
    let requests: NativeRequest[] = []
    const adapter = createNativeSessionApiAdapter({ codexNativeAction } as unknown as ApiClient, {
        sessionId: 'session', threadId: 'thread', setSettingsError: vi.fn(),
        getState: () => ({ model: null, projectedRequests: {},
            thread: { requests, detail: {}, refreshDetail: vi.fn(), applySettings: vi.fn() } }),
    })
    const approve = adapter.approvePermission
    requests = [{ id: 21, method: 'item/commandExecution/requestApproval', params: {} }]
    await approve('session', '21')
    expect(codexNativeAction).toHaveBeenCalledWith('thread', 'requests/21', { result: { decision: 'accept' } })
    requests = []
    await expect(approve('session', '21')).resolves.toBeUndefined()
    expect(codexNativeAction).toHaveBeenCalledTimes(1)
})

it('projects a Computer Use consent form and answers only the scope offered by the card', async () => {
    const request = { id: 7, method: 'mcpServer/elicitation/request', receivedAt: 100, params: {
        serverName: 'node_repl', mode: 'form', message: 'Allow Codex to use Task Manager?',
        _meta: { connector_id: 'computer-use', codex_approval_kind: 'mcp_tool_call', tool_params: { app: 'Taskmgr.exe' } },
        requestedSchema: { type: 'object', properties: {} },
    } }
    const state = () => projectNativeItems([], [request]).requests
    expect(state()['7']).toMatchObject({ tool: 'Computer Use', arguments: { app: 'Taskmgr.exe', message: request.params.message } })
    const codexNativeAction = vi.fn().mockResolvedValue({ resolved: true })
    const adapter = createNativeSessionApiAdapter({ codexNativeAction } as unknown as ApiClient, {
        sessionId: 'session', threadId: 'thread', setSettingsError: vi.fn(),
        getState: () => ({ model: null, projectedRequests: state(), thread: {
            requests: [request], detail: {}, refreshDetail: vi.fn(), applySettings: vi.fn(),
        } }),
    })
    await adapter.approvePermission('session', '7')
    expect(codexNativeAction).toHaveBeenLastCalledWith('thread', 'requests/7', { result: { action: 'accept', content: {} } })
    await adapter.denyPermission('session', '7')
    expect(codexNativeAction).toHaveBeenLastCalledWith('thread', 'requests/7', { result: { action: 'decline', content: null } })
    await expect(adapter.approvePermission('session', '7', { decision: 'approved_for_session' })).rejects.toThrow()
    await expect(adapter.approveComputerUse('7', 'session')).rejects.toThrow()
    const meta = request.params._meta
    Object.assign(meta, { persist: ['session', 'always'] })
    expect(state()['7'].arguments).toMatchObject({ persist: ['session', 'always'] })
    for (const persist of ['session', 'always'] as const) {
        await adapter.approveComputerUse('7', persist)
        expect(codexNativeAction).toHaveBeenLastCalledWith('thread', 'requests/7', {
            result: { action: 'accept', content: {}, _meta: { persist } },
        })
    }
    Object.assign(meta, { persist: 'session' })
    expect(state()['7'].arguments).toMatchObject({ persist: ['session'] })
    await expect(adapter.approveComputerUse('7', 'always')).rejects.toThrow()
    Object.assign(meta, { persist: ['session', 'always'], tool_params: { app: 'computer-audio' } })
    expect(state()['7'].arguments).toMatchObject({ persist: ['session'] })
    await expect(adapter.approveComputerUse('7', 'always')).rejects.toThrow()
    request.params.requestedSchema.properties = { choice: { type: 'string' } }
    expect(state()['7']).toBeUndefined()
    await expect(adapter.approvePermission('session', '7')).rejects.toThrow('mcpServer/elicitation/request')
    expect(codexNativeAction).toHaveBeenCalledTimes(4)
})

it('projects browser consent for the precise origin and honors only offered scopes', async () => {
    const request = { id: 9, method: 'mcpServer/elicitation/request', receivedAt: 100, params: {
        serverName: 'cua_repl', mode: 'form', message: 'Allow Browser use to access https://example.com?',
        _meta: { connector_id: 'browser-use', codex_approval_kind: 'mcp_tool_call', tool_name: 'access_browser_origin',
            origin: 'https://example.com', tool_params: { origin: 'https://example.com' }, persist: 'always' },
        requestedSchema: { type: 'object', properties: {} },
    } }
    const state = () => projectNativeItems([], [request]).requests
    expect(state()['9']).toMatchObject({ tool: 'Browser Use', arguments: { origin: 'https://example.com', persist: ['always'] } })
    const codexNativeAction = vi.fn().mockResolvedValue({ resolved: true })
    const adapter = createNativeSessionApiAdapter({ codexNativeAction } as unknown as ApiClient, {
        sessionId: 'session', threadId: 'thread', setSettingsError: vi.fn(),
        getState: () => ({ model: null, projectedRequests: state(), thread: {
            requests: [request], detail: {}, refreshDetail: vi.fn(), applySettings: vi.fn(),
        } }),
    })
    await adapter.approvePermission('session', '9')
    expect(codexNativeAction).toHaveBeenCalledExactlyOnceWith('thread', 'requests/9', { result: { action: 'accept', content: {} } })
    await expect(adapter.approveComputerUse('9', 'session')).rejects.toThrow()
    request.params._meta.tool_name = 'other_action'
    expect(state()['9']).toBeUndefined()
    request.params._meta.tool_name = 'access_browser_origin'
    request.params._meta.origin = 'https://other.example'
    expect(state()['9']).toBeUndefined()
    await expect(adapter.approvePermission('session', '9')).rejects.toThrow()
})

it('keeps a dismissed Native question local across reloads and retires old turns', async () => {
    const scope = { key: 'user', persistent: true }
    const dismissals = createQuestionDismissals(scope, 'endpoint', 'thread')
    const item = { turnId: 'old', item: { id: 'question', type: 'agentMessage', questions: [{ title: 'Continue?' }] } }
    const request = 'native-async:question'
    const codexNativeAction = vi.fn()
    const adapter = createNativeSessionApiAdapter({ codexNativeAction } as unknown as ApiClient, {
        sessionId: 'session', threadId: 'thread', setSettingsError: vi.fn(), dismissAsyncQuestion: dismissals.add,
        getState: () => ({ model: null, projectedRequests: projectNativeItems([item], []).requests,
            thread: { requests: [], detail: { activeTurn: null }, refreshDetail: vi.fn(), applySettings: vi.fn() } }),
    })
    await adapter.denyPermission('session', request, { decision: 'abort' })
    await adapter.denyPermission('session', request)
    expect(codexNativeAction).not.toHaveBeenCalled()
    const restored = createQuestionDismissals(scope, 'endpoint', 'thread').read()
    expect(restored.has(request)).toBe(true)
    expect(createQuestionDismissals(scope, 'other', 'thread').read().has(request)).toBe(false)
    const closed = projectNativeItems([item], [], true, undefined, undefined, undefined, restored)
    expect(closed.requests[request]).toBeUndefined()
    expect(closed.messages.some(message => message.id === request + ':result')).toBe(true)
    expect(projectNativeItems([item], [], true, undefined, 'new').requests[request]).toBeUndefined()
    expect(projectNativeItems([item, { turnId: 'new', item: { id: 'next', type: 'userMessage' } }], []).requests[request]).toBeUndefined()
})

it('sends only nonblank Native answers once during concurrent submits', async () => {
    const questionItem = { item: { id: 'question', type: 'agentMessage', questions: [{ title: 'Continue?', options: ['Yes'] }] } }
    const mixed = { item: { ...questionItem.item, questions: [...questionItem.item.questions, { title: 'Skipped' }] } }
    const projected = projectNativeItems([mixed], [])
    const codexNativeAction = vi.fn().mockResolvedValue({})
    const adapter = createNativeSessionApiAdapter({ codexNativeAction } as unknown as ApiClient, {
        sessionId: 'session', threadId: 'thread', setSettingsError: vi.fn(),
        getState: () => ({ model: null, projectedRequests: projected.requests,
            thread: { requests: [], detail: { activeTurn: { id: 'turn', status: 'inProgress' } }, refreshDetail: vi.fn(), applySettings: vi.fn() } }),
    })

    const id = JSON.stringify(['request_user_input_async', 'question', 0])
    const skipped = JSON.stringify(['request_user_input_async', 'question', 1])
    await adapter.approvePermission('session', 'native-async:question', { answers: { [id]: ['  '] } })
    expect(codexNativeAction).not.toHaveBeenCalled()
    const submit = () => adapter.approvePermission('session', 'native-async:question', { answers: { [id]: ['Yes'], [skipped]: [] } })
    await Promise.all([submit(), submit()])
    expect(codexNativeAction).toHaveBeenCalledExactlyOnceWith('thread', 'messages', expect.objectContaining({ expectedTurnId: 'turn' }))
    const text = codexNativeAction.mock.calls[0][2].text
    expect(parseNativeQuestionReply(text)).toEqual([{
        questionItemId: id, question: 'Continue?', answer: 'Yes'
    }])
    const afterReply = projectNativeItems([questionItem, { item: { id: 'reply', type: 'userMessage', content: [{ type: 'text', text }] } }], [])
    expect(afterReply.requests['native-async:question']).toBeUndefined()
})

it('preserves cache identity and reads the bound native outline through the real client', async () => {
    const token = `header.${btoa(JSON.stringify({ ns: 'test', uid: 'reader' }))}.signature`
    const client = new ApiClient(token, { baseUrl: 'https://hub.example' }).withCodexNativeEndpoint('windows')
    const sessionId = 'native-session'
    const adapter = createNativeSessionApiAdapter(client, {
        sessionId, threadId: 'thread',
        getState: () => ({ model: null, projectedRequests: {},
            thread: { requests: [], detail: {}, refreshDetail: vi.fn(), applySettings: vi.fn() } }),
        setSettingsError: vi.fn(),
    })
    const originalFetch = globalThis.fetch
    const page = { items: [], next: null, scanned: 1, epoch: null, reachedHead: false }
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(page), { status: 200 }))
    globalThis.fetch = fetchMock
    try {
        expect(adapter.getConversationCacheScope()).toEqual(client.getConversationCacheScope())
        expect(adapter.getConversationCacheScope().persistent).toBe(true)
        await expect(adapter.getConversationOutline(sessionId, { kind: 'native-turns', cursor: 'opaque' }, ['known-user'])).resolves.toEqual(page)
        const url = new URL(String(fetchMock.mock.calls[0][0]))
        expect(url.pathname).toBe('/api/codex-native/threads/thread/outline')
        expect(url.searchParams.get('endpointId')).toBe('windows')
        expect(url.searchParams.get('cursor')).toBe('opaque')
        expect(url.searchParams.get('stopIds')).toBe('["known-user"]')
        await expect(adapter.getConversationOutline(sessionId, {
            kind: 'runner', beforeAt: null, beforeSeq: null, epoch: null,
        })).rejects.toThrow('turn-summary continuation')
        await adapter.getCodexNativeTurnContext('unbound-thread', 'turn-id', 'user-id')
        const contextUrl = new URL(String(fetchMock.mock.calls[1][0]))
        expect(contextUrl.pathname).toBe('/api/codex-native/threads/thread/outline-context')
        expect(contextUrl.searchParams.get('endpointId')).toBe('windows')
        expect(contextUrl.searchParams.get('turnId')).toBe('turn-id')
        expect(contextUrl.searchParams.get('itemId')).toBe('user-id')
        expect(fetchMock).toHaveBeenCalledTimes(2)
    } finally {
        globalThis.fetch = originalFetch
    }
})
