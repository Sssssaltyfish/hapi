import { asString, isObject } from '@hapi/protocol';
import { logger } from '@/ui/logger';
import type { AcpStdioTransport } from './AcpStdioTransport';

type Transport = Pick<AcpStdioTransport, 'sendRequest' | 'sendNotification'>;
// Matches the Hub's SideQuestion RPC deadline.
const SIDE_QUESTION_TIMEOUT_MS = 80_000;
const SIDE_QUESTION_PROMPT = 'Answer this informational question briefly in the user’s language. Use the conversation and, when needed, the workspace file-reading and search tools. Report the findings directly in your answer. No implementation or plan artifact is needed. Keep the investigation read-only. Do not modify files, start jobs, or change the main conversation.';

/** Forks share the ACP connection, but never install a main prompt handler. */
export class AcpSideQuestions {
    private readonly updates = new Map<string, (update: unknown) => void>();
    private readonly closing = new AbortController();
    private readonly pending = new Set<Promise<string>>();

    constructor(private readonly transport: Transport) {}

    update(sessionId: string, update: unknown): void {
        this.updates.get(sessionId)?.(update);
    }

    async close(): Promise<void> {
        this.closing.abort();
        if (this.pending.size === 0) return;
        // If the agent stopped answering during fork, disconnecting the process
        // also stops its workers. Do not hold up main-session shutdown for 80s.
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            await Promise.race([
                Promise.allSettled(this.pending),
                new Promise<void>(resolve => { timer = setTimeout(resolve, 3_000); })
            ]);
        } finally {
            clearTimeout(timer);
        }
    }

    async ask(sourceId: string, cwd: string, question: string, signal: AbortSignal): Promise<string> {
        const run = this.run(sourceId, cwd, question, AbortSignal.any([
            signal, this.closing.signal, AbortSignal.timeout(SIDE_QUESTION_TIMEOUT_MS)
        ]));
        this.pending.add(run);
        try {
            return await run;
        } finally {
            this.pending.delete(run);
        }
    }

    private async run(sourceId: string, cwd: string, question: string, signal: AbortSignal): Promise<string> {
        signal.throwIfAborted();
        // Even if canceled during fork, wait for its ID so it can be closed.
        const fork = await this.transport.sendRequest('session/fork', {
            sessionId: sourceId, cwd, mcpServers: []
        }, { timeoutMs: SIDE_QUESTION_TIMEOUT_MS });
        const sessionId = isObject(fork) ? asString(fork.sessionId) : null;
        if (!sessionId || sessionId === sourceId) throw new Error('AGY did not create an independent side conversation.');

        let text = '';
        let prompting = false;
        const stopped = Promise.withResolvers<never>();
        const onAbort = () => stopped.reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
        try {
            signal.throwIfAborted();
            // Set the fork's mode independently of the main conversation.
            await Promise.race([stopped.promise, this.transport.sendRequest('session/set_mode', { sessionId, modeId: 'plan' })]);
            signal.throwIfAborted();
            this.updates.set(sessionId, update => {
                if (!isObject(update)) return;
                if (update.sessionUpdate !== 'agent_message_chunk' || !isObject(update.content)
                    || update.content.type !== 'text' || typeof update.content.text !== 'string') return;
                if (text.length + update.content.text.length > 32_768) {
                    stopped.reject(new Error('AGY returned an oversized side answer.'));
                } else {
                    text += update.content.text;
                }
            });
            prompting = true;
            const answer = await Promise.race([stopped.promise, this.transport.sendRequest('session/prompt', {
                sessionId,
                prompt: [{ type: 'text', text: `${SIDE_QUESTION_PROMPT}\nWorkspace: ${JSON.stringify(cwd)}\n\n${question}` }]
            })]);
            prompting = false;
            signal.throwIfAborted();
            if (!isObject(answer) || answer.stopReason !== 'end_turn' || !text.trim()) {
                throw new Error('AGY did not complete the side answer.');
            }
            return text.trim();
        } finally {
            this.updates.delete(sessionId);
            signal.removeEventListener('abort', onAbort);
            if (prompting) this.transport.sendNotification('session/cancel', { sessionId });
            await this.transport.sendRequest('session/close', { sessionId }, { timeoutMs: 3_000 }).catch(error => {
                logger.warn('[ACP] Could not close side question fork', error);
            });
        }
    }
}
