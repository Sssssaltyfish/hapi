import { afterEach, describe, expect, it, vi } from 'vitest';
import { AcpSdkBackend } from './AcpSdkBackend';
import { AcpStdioTransport } from './AcpStdioTransport';

async function setup() {
    const fork = Promise.withResolvers<unknown>();
    const prompt = Promise.withResolvers<unknown>();
    const transport = {
        onNotification: vi.fn<(fn: (method: string, params: unknown) => void) => void>(),
        registerRequestHandler: vi.fn<(method: string, handler: (params: unknown, id: number) => Promise<unknown>) => void>(),
        onStderrError: vi.fn(), sendNotification: vi.fn(), close: vi.fn(),
        sendRequest: vi.fn(async (method: string, _params?: unknown) => {
            if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { fork: {}, close: {} } } };
            if (method === 'session/new') return { sessionId: 'parent' };
            if (method === 'session/fork') return fork.promise;
            if (method === 'session/prompt') return prompt.promise;
            return {};
        })
    };
    vi.spyOn(AcpStdioTransport, 'create').mockResolvedValue(transport as unknown as AcpStdioTransport);
    const backend = new AcpSdkBackend({ command: 'agy', flavor: 'agy', elicitationForm: true });
    await backend.initialize();
    await backend.newSession({ cwd: '/project', mcpServers: [] });
    const update = (sessionId: string, update: unknown) =>
        transport.onNotification.mock.calls[0][0]('session/update', { sessionId, update });
    const request = (method: string, params: unknown) =>
        transport.registerRequestHandler.mock.calls.find(([name]) => name === method)![1](params, 1);
    const controller = new AbortController();
    const answer = backend.askSideQuestion('parent', '/project', 'Which word?', controller.signal);
    return { transport, update, request, backend, answer, controller, fork, prompt };
}

afterEach(() => vi.restoreAllMocks());

describe('AGY ACP side question fork', () => {
    it('isolates interleaved updates, permissions and questions from the parent', async () => {
        const { backend, transport, update, request, answer, fork, prompt } = await setup();
        const parentEcho = vi.fn();
        const parentPermission = vi.fn();
        const parentForm = vi.fn();
        backend.setUserMessageChunkListener(parentEcho);
        backend.onPermissionRequest(parentPermission);
        backend.onFormElicitation(parentForm);
        fork.resolve({ sessionId: 'side' });
        await vi.waitFor(() => expect(transport.sendRequest.mock.calls.at(-1)?.[0]).toBe('session/prompt'));
        for (const [session, type, text] of [
            ['side', 'agent_message_chunk', 'blue'],
            ['parent', 'agent_message_chunk', 'red'],
            ['side', 'agent_thought_chunk', 'private'],
            ['side', 'user_message_chunk', 'question'],
            ['parent', 'user_message_chunk', 'main'],
            ['side', 'agent_message_chunk', 'berry']
        ]) update(session, { sessionUpdate: type, content: { type: 'text', text } });
        update('side', { sessionUpdate: 'tool_call', toolCallId: 'read-1', kind: 'read' });
        update('side', { sessionUpdate: 'tool_call_update', toolCallId: 'read-1', status: 'completed' });
        await expect(request('session/request_permission', { sessionId: 'side' })).resolves.toEqual({ outcome: { outcome: 'cancelled' } });
        await expect(request('elicitation/create', { sessionId: 'side', mode: 'form', requestedSchema: {} })).resolves.toEqual({ action: 'cancel' });
        prompt.resolve({ stopReason: 'end_turn' });
        await expect(answer).resolves.toBe('blueberry');
        expect(parentPermission).not.toHaveBeenCalled();
        expect(parentForm).not.toHaveBeenCalled();
        expect(parentEcho.mock.calls).toEqual([['main']]);
        expect(transport.sendRequest.mock.calls.at(-1)).toEqual(['session/close', { sessionId: 'side' }, expect.anything()]);
        await backend.disconnect();
    });

    it.each(['cancel', 'disconnect'])('cancels and closes only the fork on %s', async reason => {
        const { backend, transport, controller, answer, fork, prompt } = await setup();
        fork.resolve({ sessionId: 'side' });
        await vi.waitFor(() => expect(transport.sendRequest.mock.calls.at(-1)?.[0]).toBe('session/prompt'));
        const rejection = expect(answer).rejects.toThrow();
        if (reason === 'cancel') controller.abort();
        if (reason === 'disconnect') await backend.disconnect();
        await rejection;
        expect(transport.sendNotification.mock.calls).toEqual([['session/cancel', { sessionId: 'side' }]]);
        expect(transport.sendRequest.mock.calls.at(-1)).toEqual(['session/close', { sessionId: 'side' }, expect.anything()]);
        prompt.resolve({ stopReason: 'cancelled' });
        if (reason !== 'disconnect') await backend.disconnect();
    });

    it('closes a fork whose ID arrives after cancellation without prompting it', async () => {
        const { backend, transport, controller, answer, fork } = await setup();
        controller.abort();
        fork.resolve({ sessionId: 'side' });
        await expect(answer).rejects.toThrow();
        expect(transport.sendRequest.mock.calls.slice(2).map(call => call[0])).toEqual(['session/fork', 'session/close']);
        await backend.disconnect();
    });
});
