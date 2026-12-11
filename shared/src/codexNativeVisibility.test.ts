import { describe, expect, test } from 'bun:test'
import { isCodexDesktopOwned, isNativeBackgroundThread } from './codexNativeVisibility'

describe('native directory provenance', () => {
    test.each([
        { source: 'cli' }, { source: 'vscode' }, { source: 'appServer', threadSource: 'user' }, { source: 'unknown' },
    ])('does not invent background provenance for %j', thread => { expect(isNativeBackgroundThread(thread)).toBe(false) })
    test.each([
        { source: 'exec' }, { source: { subAgent: { thread_spawn: { parent_thread_id: 'root' } } } },
        { source: 'subAgentThreadSpawn' }, { source: 'appServer', parentThreadId: 'root' },
        { source: 'appServer', ephemeral: true }, { source: 'appServer', threadSource: 'agent_created_thread' },
        { source: 'cli', originator: 'codex_exec' },
    ])('recognizes positive background provenance for %j', thread => { expect(isNativeBackgroundThread(thread)).toBe(true) })
})

describe('Codex Desktop ownership', () => {
    test('recognizes persisted native directory and attached-runtime identities', () => {
        expect(isCodexDesktopOwned({ flavor: 'codex', nativeCodex: { endpointId: 'desktop', threadId: 'thread' } })).toBe(true)
        expect(isCodexDesktopOwned({ flavor: 'codex', codexRuntime: { kind: 'attached', bindingId: 'binding' } })).toBe(true)
    })

    test.each([
        null, { flavor: 'codex', host: 'desktop', codexSessionId: 'thread', capabilities: { concurrentClients: true } },
        { flavor: 'codex', nativeCodex: { endpointId: 'desktop', threadId: '' } },
        { flavor: 'codex', codexRuntime: { kind: 'attached' } },
        { flavor: 'claude', nativeCodex: { endpointId: 'desktop', threadId: 'thread' } }
    ])('leaves unrelated or incomplete metadata outside the Desktop path', metadata => {
        expect(isCodexDesktopOwned(metadata)).toBe(false)
    })
})
