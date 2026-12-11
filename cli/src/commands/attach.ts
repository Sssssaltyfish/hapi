import type { CommandDefinition } from './types';
import { initializeToken } from '@/ui/tokenInit';
import { maybeAutoStartServer } from '@/utils/autoStartServer';
import { CodexAppServerClient } from '@/codex/codexAppServerClient';
import { initializeSharedClient } from '@/codex/shared/launch';
import { assertAttachableRoot, loadedThreadIds, validateAttachedEndpoint } from '@/codex/shared/attached';
import { attachDesktopThread, connectDesktopRelay, desktopIdentity, detachDesktopThread } from '@/codex/shared/desktopBridgeApi';
import { record } from '@/codex/shared/gateway';

const HELP = `Connect a loaded Desktop thread to the HAPI native directory (macOS).
  hapi attach <native-thread-id> --socket /absolute/path.sock
  hapi attach --socket /absolute/path.sock --list
  hapi detach <codex-native-session-id>

An existing Desktop connector is reused. When this process supplies the
connection, keep it running and use Ctrl-C to disconnect. Detach hides the
thread in HAPI. Use hapi codex-desktop setup for automatic discovery.`;

export function parseAttachArgs(args: string[]): { endpoint: string; threadId: string; list: boolean } {
    let endpoint: string | undefined; let threadId: string | undefined; let list = false;
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === '--socket') {
            if (endpoint) throw new Error('Duplicate --socket');
            const path = args[++i];
            if (!path || path.startsWith('-')) throw new Error('Missing --socket path');
            endpoint = path.startsWith('unix://') ? path : `unix://${path}`;
        } else if (arg === '--new-view') throw new Error('Desktop history uses a single native session. Reattach without --new-view.');
        else if (arg === '--list') list = true;
        else if (arg.startsWith('-') || threadId) throw new Error(`Unexpected attach argument: ${arg}`);
        else threadId = arg;
    }
    if (!endpoint || list && threadId || !list && !threadId) throw new Error(HELP);
    return { endpoint, threadId: threadId ?? '', list };
}

async function listLoaded(endpoint: string): Promise<void> {
    const client = new CodexAppServerClient({ endpoint: await validateAttachedEndpoint(endpoint) });
    client.setServerRequestHandler(() => {});
    try {
        await initializeSharedClient(client);
        for await (const id of loadedThreadIds(client)) {
            const thread = record(record(await client.request('thread/read', { threadId: id, includeTurns: false })).thread);
            try { assertAttachableRoot(thread, id); } catch { continue; }
            console.log(JSON.stringify({ threadId: id, name: thread.name ?? null, cwd: thread.cwd }));
        }
    } finally { await client.disconnect(); }
}

export const attachCommand: CommandDefinition = {
    name: 'attach', requiresRuntimeAssets: false,
    run: async ({ commandArgs }) => {
        if (commandArgs.includes('--help') || commandArgs.includes('-h')) { console.log(HELP); return; }
        try {
            if (process.platform !== 'darwin') throw new Error('External desktop attachment is currently supported only on macOS');
            const { list, ...options } = parseAttachArgs(commandArgs);
            if (list) return await listLoaded(options.endpoint);
            await initializeToken(); await maybeAutoStartServer();
            const identity = await desktopIdentity();
            const abort = new AbortController();
            const stop = () => abort.abort();
            const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;
            for (const signal of signals) process.on(signal, stop);
            try {
                const relay = await connectDesktopRelay(identity, options.endpoint, abort.signal);
                try {
                    const result = await attachDesktopThread(identity, relay.endpointId, options.threadId, 'manual', abort.signal);
                    console.log(`Attached HAPI session: ${result.sessionId}`);
                    if (relay.active) {
                        console.log('This process supplies the Desktop connection. Press Ctrl-C to disconnect.');
                        await relay.closed;
                    }
                } finally { relay.close(); }
            } finally {
                for (const signal of signals) process.off(signal, stop);
            }
        } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
    }
};

export const detachCommand: CommandDefinition = {
    name: 'detach', requiresRuntimeAssets: false,
    run: async ({ commandArgs }) => {
        if (commandArgs.includes('--help') || commandArgs.includes('-h')) { console.log(HELP); return; }
        try {
            if (commandArgs.length !== 1 || commandArgs[0].startsWith('-')) throw new Error('Usage: hapi detach <hapi-session-id>');
            await initializeToken();
            await detachDesktopThread(await desktopIdentity(), commandArgs[0]);
            console.log('Desktop thread hidden in HAPI.');
        } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
    }
};
