import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { logger } from '@/ui/logger'
import { CodexAppServerClient } from '../codexAppServerClient'
import { assertAttachableRoot, AttachedIneligibleThreadError, loadedThreadIds, validateAttachedEndpoint } from './attached'
import { attachDesktopThread, connectDesktopRelay, desktopIdentity } from './desktopBridgeApi'
import { record, string } from './gateway'

type Relay = Awaited<ReturnType<typeof connectDesktopRelay>>

/** Report newly loaded roots to the native directory. NativeService owns subscriptions and all session data. */
export async function syncLoadedRoots(
    loaded: Set<string>, settled: Set<string>, retryAt: Map<string, number>,
    enroll: (id: string) => Promise<void>, report: (message: string) => void
): Promise<void> {
    for (const id of settled) if (!loaded.has(id)) settled.delete(id)
    for (const id of retryAt.keys()) if (!loaded.has(id)) retryAt.delete(id)
    const pending = [...loaded].filter(id => !settled.has(id) && (retryAt.get(id) ?? 0) <= Date.now())
    // Bound native reads while still making progress on large existing desktops.
    await Promise.all(pending.slice(0, 4).map(async id => {
        try {
            await enroll(id)
            settled.add(id)
            retryAt.delete(id)
        } catch (error) {
            if (error instanceof AttachedIneligibleThreadError) settled.add(id)
            else {
                retryAt.set(id, Date.now() + 15_000)
                report(error instanceof Error ? error.message : String(error))
            }
        }
    }))
}

export async function syncCodexDesktop(home: string, signal: AbortSignal, checkSettings?: () => Promise<void>): Promise<void> {
    const endpoint = `unix://${join(home, 'app-server-control', 'app-server-control.sock')}`
    const identity = await desktopIdentity()
    const settled = new Set<string>()
    const retryAt = new Map<string, number>()
    let relay: Relay | undefined
    let nextElection = 0
    let discovery: CodexAppServerClient | undefined
    const close = async () => {
        relay?.close()
        relay = undefined
        const current = discovery
        discovery = undefined
        await current?.disconnect()
    }
    const onAbort = () => { void close().catch(() => {}) }
    signal.addEventListener('abort', onAbort, { once: true })
    const report = (message: string) => logger.debug(`[Codex Desktop] ${message}`)
    let lastError: string | undefined
    try {
        while (!signal.aborted) {
            await checkSettings?.()
            try {
                if (!discovery) {
                    const socket = await validateAttachedEndpoint(endpoint)
                    signal.throwIfAborted()
                    discovery = new CodexAppServerClient({ endpoint: socket })
                    discovery.setServerRequestHandler(() => {})
                    await discovery.connect()
                    const info = await discovery.initialize({ clientInfo: { name: 'hapi_desktop_sync', version: '1' }, capabilities: { experimentalApi: true } })
                    const nativeHome = string(info.codexHome)
                    if (!nativeHome || await realpath(nativeHome) !== await realpath(home)) throw new Error('Desktop daemon reported a different CODEX_HOME')
                }
                if (!relay || (!relay.active && Date.now() >= nextElection)) {
                    relay?.close()
                    relay = await connectDesktopRelay(identity, endpoint, signal)
                    if (relay.active) {
                        const elected = relay
                        void elected.closed.then(() => { if (relay === elected) relay = undefined })
                    }
                    nextElection = Date.now() + 5_000
                }
                const endpointId = relay.endpointId
                const loaded = new Set<string>()
                for await (const id of loadedThreadIds(discovery)) loaded.add(id)
                const client = discovery
                await syncLoadedRoots(loaded, settled, retryAt, async id => {
                    const result = record(await client.request('thread/read', { threadId: id, includeTurns: false }))
                    assertAttachableRoot(record(result.thread), id)
                    await attachDesktopThread(identity, endpointId, id, 'auto', signal)
                }, report)
                lastError = undefined
            } catch (error) {
                if (signal.aborted) break
                const message = error instanceof Error ? error.message : String(error)
                if (lastError !== message) report(message)
                lastError = message
                await close()
                settled.clear()
            }
            await delay(1_000, undefined, { signal }).catch(error => { if (!signal.aborted) throw error })
        }
    } finally {
        signal.removeEventListener('abort', onAbort)
        await close()
    }
}
