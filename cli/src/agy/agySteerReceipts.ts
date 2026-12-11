import { unwatchFile, watchFile } from 'node:fs';
import { agyTranscriptPaths, readAgyTranscriptStepsAfter, type AgyTranscriptStep } from './agyReactiveWakeup';

function isUserInput(step: AgyTranscriptStep): boolean {
    return step.source === 'USER_EXPLICIT' && step.type === 'USER_INPUT';
}

function requestText(content: string): string {
    const text = content.replace(/\r\n/g, '\n').trim();
    const start = '<USER_REQUEST>\n';
    const end = '\n</USER_REQUEST>';
    const metadata = end + '\n<ADDITIONAL_METADATA>';
    if (text.startsWith(start)) {
        if (text.endsWith(end)) return text.slice(start.length, -end.length).trim();
        const boundary = text.lastIndexOf(metadata);
        if (boundary >= start.length && text.endsWith('</ADDITIONAL_METADATA>')) {
            return text.slice(start.length, boundary).trim();
        }
    }
    return text;
}

type Receipt = { text: string; after: number; accept?: () => void };

/** AGY can persist a steer as USER_INPUT without sending its ACP user echo. */
export class AgySteerReceipts {
    private readonly expected: Receipt[];
    private readonly files: string[];
    private watching = false;

    constructor(private readonly brainDir: string, private readonly sessionId: string, private cursor: number, mainPrompt: string) {
        const paths = agyTranscriptPaths(brainDir, sessionId);
        this.files = paths ? [paths.compactPath, paths.fullPath] : [];
        // The main prompt can land on disk after a steer with identical text.
        this.expected = [{ text: mainPrompt.replace(/\r\n/g, '\n').trim(), after: cursor }];
    }

    track(text: string, after: number, accept: () => void): (rejected?: boolean) => void {
        const receipt = { text: text.replace(/\r\n/g, '\n').trim(), after, accept };
        this.expected.push(receipt);
        if (!this.watching) {
            this.watching = true;
            for (const path of this.files) watchFile(path, { interval: 500, persistent: false }, this.refresh);
        }
        return (rejected) => {
            // A late transcript row for an ACP-acknowledged steer still consumes
            // its own slot. Only an explicit rejection makes the slot reusable.
            const index = this.expected.indexOf(receipt);
            if (index >= 0) {
                if (rejected) this.expected.splice(index, 1);
                else this.expected[index]!.accept = undefined;
            }
            if (!this.expected.some(entry => entry.accept)) this.close();
        };
    }

    readonly refresh = (): void => {
        if (!this.watching) return;
        const steps = readAgyTranscriptStepsAfter(this.brainDir, this.sessionId, this.cursor, isUserInput);
        for (const step of steps) {
            // The full transcript may be flushed after its truncated counterpart.
            if (step.truncated_fields?.includes('content')) break;
            this.cursor = Math.max(this.cursor, step.step_index);
            if (step.status !== 'DONE' || typeof step.content !== 'string') continue;
            const text = requestText(step.content);
            const index = this.expected.findIndex(entry => entry.after < step.step_index && entry.text === text);
            if (index >= 0) this.expected.splice(index, 1)[0]!.accept?.();
        }
    };

    close(): void {
        if (!this.watching) return;
        this.watching = false;
        for (const path of this.files) unwatchFile(path, this.refresh);
    }
}
