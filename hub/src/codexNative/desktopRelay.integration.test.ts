import { expect, test } from 'bun:test'
import { Server as Engine } from '@socket.io/bun-engine'
import { Server } from 'socket.io'
import { chmod, mkdir, mkdtemp, rename, rm, symlink, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../store'
import { registerCliHandlers } from '../socket/handlers/cli'
import type { CliSocketWithData } from '../socket/socketTypes'
import { NativeRegistry } from './registry'

// Run the real CLI connector in its own process and profile, as launchd does.
const connector = `
import { startDesktopRelay } from './src/codex/shared/desktopRelay'
try {
    const relay = await startDesktopRelay({ endpoint: process.env.TEST_SOCKET, token: process.env.TEST_TOKEN,
        machineId: 'test-desktop', label: 'Test Desktop' })
    process.send({ endpointId: relay.endpointId, active: relay.active })
    await relay.closed
} catch (error) { process.send({ error: error.message }) }
`

test.skipIf(process.platform === 'win32')('Desktop relay isolates namespaces and tears down native approvals and calls on transport loss', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hapi-relay-'))
    const path = join(dir, 'Codex Desktop:本地.sock')
    const control = join(dir, 'app-server-control', 'app-server-control.sock')
    await mkdir(join(dir, 'app-server-control'))
    await symlink(path, control)
    const large = 'x'.repeat(2 * 1024 * 1024) + '終'
    const holding = Promise.withResolvers<void>()
    const answer = Promise.withResolvers<unknown>()
    const daemon = Bun.serve({
        unix: path,
        fetch(request, server) {
            return server.upgrade(request) ? undefined : new Response(null, { status: 400 })
        },
        websocket: {
            message(ws, data) {
                const message = JSON.parse(String(data))
                if (message.method === 'initialize') ws.send(JSON.stringify({ id: message.id, result: {} }))
                if (message.method === 'thread/read') ws.send(JSON.stringify({ id: message.id, result: large }))
                if (message.method === 'reject') ws.send(JSON.stringify({
                    id: message.id, error: { code: -32010, message: 'Thread is busy', data: { threadId: 't' } },
                }))
                if (message.method === 'hold') {
                    ws.send(JSON.stringify({ id: 'desktop-17', method: 'item/tool/requestUserInput', params: { threadId: 't' } }))
                    holding.resolve()
                }
                if (message.id === 'desktop-17') answer.resolve(message)
            },
        },
    })
    await chmod(path, 0o600)
    const store = new Store(':memory:')
    store.machines.getOrCreateMachine('test-desktop', {}, null, 'owner')
    const registry = new NativeRegistry([])
    const io = new Server()
    const engine = new Engine({ path: '/socket.io/', maxHttpBufferSize: 4 * 1024 * 1024 })
    io.bind(engine)
    const cli = io.of('/cli')
    cli.use((socket, next) => {
        socket.data.namespace = socket.handshake.auth.token
        next()
    })
    cli.on('connection', socket => registerCliHandlers(socket as CliSocketWithData, {
        io, store, nativeRegistry: registry, rpcRegistry: {} as never, terminalRegistry: {} as never,
    }))
    const hub = Bun.serve({ hostname: '127.0.0.1', port: 0, ...engine.handler() })
    const children: ReturnType<typeof Bun.spawn>[] = []
    const start = (token: string, address = control) => new Promise<{ endpointId: string; active: boolean; error?: string }>((resolve, reject) => {
        const child = Bun.spawn([process.execPath, '-e', connector], {
            cwd: join(import.meta.dir, '../../../cli'),
            env: { ...process.env, HAPI_HOME: dir, CODEX_HOME: dir, HAPI_API_URL: `http://127.0.0.1:${hub.port}`,
                TEST_SOCKET: 'unix://' + address, TEST_TOKEN: token },
            ipc: resolve, onExit: (_child, code) => { if (code) reject(new Error('Connector exited: ' + code)) },
            stdout: 'ignore', stderr: 'inherit',
        })
        children.push(child)
    })
    try {
        expect((await start('foreign')).error).toMatch(/disconnect/i)
        const owner = await start('owner')
        expect(owner.active).toBe(true)
        const service = registry.get('owner', owner.endpointId)!.service
        expect(registry.get('foreign', owner.endpointId)).toBeUndefined()
        expect(await start('owner', path)).toEqual({ endpointId: owner.endpointId, active: false })
        await chmod(path, 0o660)
        const denied = await service.call('thread/read', {}).catch(error => error)
        expect(denied).toBeInstanceOf(Error)
        await chmod(path, 0o600)
        expect(await service.call('thread/read', {})).toBe(large)
        const rejected = await service.call('reject', {}).catch(error => error)
        expect(rejected).toMatchObject({
            code: -32010, message: 'Thread is busy', data: { threadId: 't' },
        })
        const approval = Promise.withResolvers<Error | undefined>()
        const pending = service.withConnection(client => {
            client.listeners.add(event => {
                if (event.method === 'hapi/request') {
                    void client.reply('desktop-17', 't', { result: { answers: {} } })
                        .then(() => approval.resolve(undefined), approval.resolve)
                }
            })
            return client.request('hold', {})
        }).catch((error: Error) => error)
        await holding.promise
        expect(await answer.promise).toEqual({ id: 'desktop-17', result: { answers: {} } })
        // Drop the transport, allowing the existing CLI process to reconnect.
        for (const peer of cli.sockets.values()) peer.conn.close()
        expect(await pending).toBeInstanceOf(Error)
        expect(await approval.promise).toBeInstanceOf(Error)
        expect(registry.get('owner', owner.endpointId)).toBeUndefined()
        const deadline = Date.now() + 10_000
        while (!registry.get('owner', owner.endpointId) && Date.now() < deadline) await Bun.sleep(20)
        const replacement = registry.get('owner', owner.endpointId)!.service
        expect(replacement).not.toBe(service)
        expect(await replacement.call('thread/read', {})).toBe(large)
        cli.disconnectSockets(true)
        const moved = join(dir, 'desktop-restarted.sock')
        await rename(path, moved)
        await unlink(control)
        await symlink(moved, control)
        expect(await start('owner')).toEqual(owner)
    } finally {
        for (const child of children) child.kill()
        await Promise.all(children.map(child => child.exited))
        await io.close()
        hub.stop(true)
        daemon.stop(true)
        store.close()
        await rm(dir, { recursive: true, force: true })
    }
}, 30_000)
