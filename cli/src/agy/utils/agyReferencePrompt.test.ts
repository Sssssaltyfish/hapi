import { describe, expect, it, vi } from 'vitest';
import { serializeResponseAnnotations } from '@hapi/protocol/codexInputContext';
import { inspectPeer, PeerFlavorMismatchError } from '@/modules/pingPeer/pingPeer';
import { resolveAgySkillPrompt, resolveAgyVisualizeCommand } from './agySkillPrompt';
import { formatQueuedAgyReferenceMessage, prepareAgyReferencePrompt } from './agyReferencePrompt';

vi.mock('@/modules/pingPeer/pingPeer', () => ({ inspectPeer: vi.fn(), PeerFlavorMismatchError: class extends Error {} }));
vi.mock('./agyRules', () => ({ resolveAgyRuleReferences: vi.fn(async message => message) }));
vi.mock('./agySkillPrompt', () => ({
    resolveAgySkillPrompt: vi.fn(async message => message.replace('$demo', '/demo')),
    resolveAgyVisualizeCommand: vi.fn(async message => message),
}));

const peerId = '12345678-1234-1234-1234-123456789abc';
const options = { directory: '/workspace', sessionId: 'current', commands: [] };

describe('AGY reference prompts', () => {
    it('renders selections and user notes without Desktop instructions or source IDs', async () => {
        const input = serializeResponseAnnotations('Explain this', [{
            text: 'File: src/main.ts · lines 3–5\nactual selected text', annotation: 'Why?',
            source: { messageId: 'source-id', startOffset: 0, endOffset: 4 },
        }]);
        const prompt = await prepareAgyReferencePrompt(input, options);
        expect(prompt).toContain('actual selected text');
        expect(prompt).toContain('User note: Why?');
        expect(prompt).toContain('File: src/main.ts · lines 3–5');
        expect(prompt).not.toMatch(/codex-annotation|response-annotations|source-id|read_thread/);
    });

    it('keeps attachment and skill offsets relative to the request body', async () => {
        const input = serializeResponseAnnotations('$demo explain', [{ text: 'quote' }]);
        const attachment = { id: 'a', filename: 'a.txt', path: '/tmp/a.txt', mimeType: 'text/plain', size: 3 };
        const queued = formatQueuedAgyReferenceMessage(input, [attachment]);
        expect(queued.skillReference).toEqual({ name: 'demo', offset: '@/tmp/a.txt\n\n'.length });
        const prompt = await prepareAgyReferencePrompt(queued.message, { ...options, skillReference: queued.skillReference });
        expect(resolveAgySkillPrompt).toHaveBeenLastCalledWith('@/tmp/a.txt\n\n$demo explain', queued.skillReference, '/workspace');
        expect(prompt).toContain('@/tmp/a.txt');
        expect(prompt).toContain('quote');
    });

    it('preserves the leading native command while appending quote context', async () => {
        const input = serializeResponseAnnotations('/generative_ui draw this', [{ text: 'quote' }]);
        const prompt = await prepareAgyReferencePrompt(input, options);
        expect(resolveAgyVisualizeCommand).toHaveBeenLastCalledWith('/generative_ui draw this', '/workspace', []);
        expect(prompt.startsWith('/generative_ui draw this')).toBe(true);
    });

    it('keeps generative_ui first when a quoted request also has an uploaded attachment', async () => {
        const input = serializeResponseAnnotations('/generative_ui draw this', [{ text: 'selected chart', annotation: 'Keep this label' }]);
        const queued = formatQueuedAgyReferenceMessage(input, [{
            id: 'image', filename: 'chart.png', path: '/tmp/chart.png', mimeType: 'image/png', size: 12,
        }]);
        const prompt = await prepareAgyReferencePrompt(queued.message, options);
        expect(prompt.startsWith('/generative_ui draw this')).toBe(true);
        expect(resolveAgyVisualizeCommand).toHaveBeenLastCalledWith('/generative_ui draw this\n\n@/tmp/chart.png', '/workspace', []);
        expect(prompt).toContain('User note: Keep this label');
        expect(prompt).toContain('@/tmp/chart.png');
    });

    it('expands only explicit AGY session citations using the current hub resolver', async () => {
        vi.mocked(inspectPeer).mockResolvedValueOnce({
            sessionId: peerId, flavor: 'agy', name: 'Other work', messages: [{ role: 'agent', text: 'Actual history', id: 'm', createdAt: 1 }],
        } as Awaited<ReturnType<typeof inspectPeer>>);
        const prompt = await prepareAgyReferencePrompt(`Compare [Other work](/sessions/${peerId})`, options);
        expect(inspectPeer).toHaveBeenLastCalledWith({ sessionIdPrefix: peerId, messageLimit: 30, expectedFlavor: 'agy' });
        expect(prompt).toContain('[assistant] Actual history');
        expect(prompt).toContain('limited page');
    });

    it('does not fetch UUIDs, bare paths, or citations inside quoted excerpts', async () => {
        const before = vi.mocked(inspectPeer).mock.calls.length;
        const message = serializeResponseAnnotations(`Discuss ${peerId} /sessions/${peerId}`, [{ text: `[Other](/sessions/${peerId})` }]);
        await prepareAgyReferencePrompt(message, options);
        expect(inspectPeer).toHaveBeenCalledTimes(before);
    });

    it('fails when the selected chat cannot be read instead of claiming UUID access', async () => {
        vi.mocked(inspectPeer).mockRejectedValueOnce(new Error('not found'));
        await expect(prepareAgyReferencePrompt(`[Other](/sessions/${peerId})`, options)).rejects.toThrow('cannot be read on this hub');
    });

    it('keeps generic non-AGY peer references in their existing tool-readable form', async () => {
        vi.mocked(inspectPeer).mockRejectedValueOnce(new PeerFlavorMismatchError('agy'));
        const message = `[Claude](/sessions/${peerId})`;
        expect(await prepareAgyReferencePrompt(message, options)).toBe(message);
    });
});
