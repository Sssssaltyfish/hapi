import { lstat, readlink, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import type { CodexAppServerClient } from '../codexAppServerClient';
import { string } from './gateway';

export class AttachedIneligibleThreadError extends Error {}

/** Explicitly trusted, same-user local UDS only. Official daemon symlinks are supported. */
export async function validateAttachedEndpoint(endpoint: string): Promise<string> {
    if (!endpoint.startsWith('unix://') || !isAbsolute(endpoint.slice(7)) || /[\0\r\n]/.test(endpoint)) {
        throw new Error('Attach requires unix:///absolute/socket/path; TCP and remote endpoints are not supported');
    }
    // Bun/macOS realpath(socket) can return EOPNOTSUPP. Canonicalize the
    // directory and explicitly follow leaf symlinks instead; never ignore
    // errors or weaken the final socket/owner/mode checks.
    let path = endpoint.slice(7);
    for (let hops = 0; ; hops++) {
        if (hops >= 40) throw new Error('Too many attached socket symlinks');
        path = join(await realpath(dirname(path)), basename(path));
        if (!(await lstat(path)).isSymbolicLink()) break;
        path = resolve(dirname(path), await readlink(path));
    }
    const socket = await stat(path); const parent = await stat(dirname(path));
    const uid = process.getuid?.();
    if (uid === undefined || !socket.isSocket() || socket.uid !== uid || (socket.mode & 0o077) !== 0 || parent.uid !== uid || (parent.mode & 0o022) !== 0) {
        throw new Error('Attach requires a same-user Unix socket in a non-writable-by-others directory');
    }
    return `unix://${path}`;
}

export async function* loadedThreadIds(client: CodexAppServerClient): AsyncGenerator<string> {
    let cursor: string | undefined;
    const seen = new Set<string>();
    do {
        const page = z.object({ data: z.array(z.string()), nextCursor: z.string().nullish() }).parse(await client.request('thread/loaded/list', { cursor }));
        yield* page.data;
        cursor = page.nextCursor ?? undefined;
        if (cursor && seen.has(cursor)) throw new Error('Codex repeated a loaded-thread cursor');
        if (cursor) seen.add(cursor);
    } while (cursor);
}

export function assertAttachableRoot(thread: Record<string, unknown>, threadId: string): string {
    const source = thread.source;
    if (thread.id !== threadId || thread.parentThreadId || thread.ephemeral === true
        || typeof source === 'object' && source !== null || typeof source === 'string' && /subagent/i.test(source)) {
        throw new AttachedIneligibleThreadError('Only persistent user-root threads can be attached');
    }
    const cwd = string(thread.cwd);
    if (!cwd || !isAbsolute(cwd)) throw new Error('Native thread has no absolute working directory');
    return cwd;
}
