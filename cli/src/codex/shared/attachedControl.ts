import type { CodexRuntimeRecord } from './registry';

/** A runner upgrading in place can ask a pre-upgrade worker to relinquish its projection. */
export async function stopLegacyAttachedWorker(runtime: CodexRuntimeRecord, sessionId: string): Promise<unknown> {
    if (runtime.kind !== 'attached' || !runtime.sessions[sessionId]?.active || !runtime.token) throw new Error('No active attached binding');
    const url = new URL(runtime.endpoint);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
        throw new Error('Invalid attached control endpoint');
    }
    const response = await fetch(`${url.origin}/detach/${encodeURIComponent(sessionId)}`, {
        method: 'POST', headers: { Authorization: `Bearer ${runtime.token}` }, redirect: 'error', signal: AbortSignal.timeout(10_000)
    });
    if (!response.ok) throw new Error(`Attached detach failed (${response.status})`);
    return response.json();
}
