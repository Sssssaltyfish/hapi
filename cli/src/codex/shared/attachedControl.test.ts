import { expect, it, vi } from 'vitest';
import { stopLegacyAttachedWorker } from './attachedControl';
import type { CodexRuntimeRecord } from './registry';

it('only stops an active pre-upgrade worker through its authenticated local control', async () => {
    const runtime: CodexRuntimeRecord = {
        id: 'worker', pid: 1, marker: 'old', kind: 'attached', command: '', args: [], codexHome: '/home',
        endpoint: 'http://127.0.0.1:12345', hub: 'local', authHash: 'hash', token: 'fixture-token',
        sessions: { sid: { active: true, threadId: 'thread', namespace: 'default' } }
    };
    const post = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ success: true }));
    try {
        await expect(stopLegacyAttachedWorker({ ...runtime, endpoint: 'http://remote:12345' }, 'sid')).rejects.toThrow();
        expect(post).not.toHaveBeenCalled();
        await expect(stopLegacyAttachedWorker(runtime, 'sid')).resolves.toEqual({ success: true });
        expect(post).toHaveBeenCalledWith('http://127.0.0.1:12345/detach/sid', expect.objectContaining({
            method: 'POST', headers: { Authorization: 'Bearer fixture-token' }, redirect: 'error'
        }));
    } finally { post.mockRestore(); }
});
