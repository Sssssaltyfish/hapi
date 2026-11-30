import { isObject } from '@hapi/protocol';
import type { AgentMessage } from '@/agent/types';
import type { SDKMessage } from '../sdk';

type BlockType = 'thinking' | 'text';
type Snapshot = Extract<AgentMessage, { type: 'reasoning' | 'text' }>;
type Block = { id: string; type: BlockType; text: string; lastSent?: number; settled?: boolean };

export class ClaudeContentStream {
    private messageId?: string;
    private blocks = new Map<number, Block>();
    private active?: Block;

    constructor(private readonly emit: (message: Snapshot) => void) {}

    /** Return only the final content positions that were already mirrored. Other
     * blocks, tool data and the SDK's message-level usage follow their usual path. */
    observe(message: SDKMessage): Set<number> | undefined {
        if (message.parent_tool_use_id != null) return;
        if (message.type === 'result') this.finish();
        if (message.type === 'assistant') return this.reconcile(message.message);
        if (message.type !== 'stream_event' || !isObject(message.event)) return;
        const event = message.event;
        if (event.type === 'message_start') {
            this.finish();
            if (isObject(event.message) && typeof event.message.id === 'string') this.messageId = event.message.id;
        } else if (event.type === 'content_block_start') {
            this.settle(this.active);
            this.active = undefined;
            const content = event.content_block;
            if (!this.messageId || typeof event.index !== 'number' || !isObject(content) ||
                (content.type !== 'thinking' && content.type !== 'text')) return;
            const type = content.type;
            this.active = { type, id: `claude-${this.messageId}-${type}-${event.index}`, text: '' };
            this.blocks.set(event.index, this.active);
            this.append(this.active, content[type]);
        } else if (event.type === 'content_block_delta' && typeof event.index === 'number') {
            const block = this.blocks.get(event.index), delta = event.delta;
            if (block && !block.settled && isObject(delta) && delta.type === `${block.type}_delta`) this.append(block, delta[block.type]);
        } else if (event.type === 'message_stop') {
            // The complete SDK assistant message may arrive after stop.
            this.settle(this.active);
        }
        return undefined;
    }

    finish(): void {
        this.settle(this.active);
        this.blocks.clear();
        this.active = undefined;
        this.messageId = undefined;
    }

    private append(block: Block, delta: unknown): void {
        if (typeof delta !== 'string' || !delta) return;
        block.text += delta;
        const now = Date.now();
        if (block.lastSent !== undefined && now - block.lastSent < 250) return;
        if (!block.text.trim()) return;
        block.lastSent = now;
        this.publish(block, true);
    }

    private publish(block: Block, live?: true): void {
        const snapshot = { id: block.id, text: block.text, ...(live ? { live } : {}) };
        this.emit(block.type === 'thinking' ? { type: 'reasoning', ...snapshot }
            : { type: 'text', streamSnapshot: true, ...snapshot });
    }

    private settle(block?: Block): void {
        if (block && !block.settled && block.lastSent !== undefined) {
            this.publish(block);
            block.settled = true;
        }
    }

    private reconcile(message: unknown): Set<number> | undefined {
        if (!isObject(message) || message.id !== this.messageId || !Array.isArray(message.content)) return;
        const consumed = new Set<number>();
        for (const [index, content] of message.content.entries()) {
            if (!isObject(content) || (content.type !== 'text' && content.type !== 'thinking')) continue;
            const text = content[content.type];
            if (typeof text !== 'string' || !text.trim()) continue;
            // The SDK can emit one assistant envelope per block. Its local index
            // then starts at zero, even for a later block in the provider stream.
            let block = this.blocks.get(index);
            if (message.content.length === 1) {
                const candidates = Array.from(this.blocks.values()).filter(value => value.type === content.type && value.lastSent !== undefined);
                block = candidates.find(value => value.text === text) ?? (candidates.length === 1 ? candidates[0] : undefined);
            }
            if (!block || block.type !== content.type || block.lastSent === undefined) continue;
            if (block.text !== text) { block.text = text; block.settled = false; }
            this.settle(block);
            consumed.add(index);
        }
        return consumed.size ? consumed : undefined;
    }
}
