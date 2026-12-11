import { describe, expect, it, spyOn } from 'bun:test'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { SyncEngine } from './syncEngine'
import { RpcGateway } from './rpcGateway'

function createEngine() {
    const store = new Store(':memory:')
    const io = {
        of: () => ({
            to: () => ({ emit: () => {} })
        })
    }
    const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
    return { store, engine }
}

describe('SyncEngine.steerQueuedMessage', () => {
    it.each(['negative reply', 'lost reply'] as const)('returns the consumed row when a %s races native acceptance', async (outcome) => {
        const { store, engine } = createEngine()
        const session = engine.getOrCreateSession(
            'steer-racing-acceptance',
            { path: '/tmp/project', host: 'localhost', flavor: 'opencode' },
            { requests: {}, completedRequests: {} }, 'default'
        )
        const message = store.messages.addMessage(session.id, { text: 'correction' }, 'accepted-local')
        const steer = spyOn(RpcGateway.prototype, 'steerQueuedMessage').mockImplementation(async () => {
            store.messages.markMessagesInvoked(session.id, ['accepted-local'], 2_000)
            if (outcome === 'lost reply') throw new Error('operation has timed out')
            return { steered: false, error: 'Message not in queue' }
        })
        try {
            expect(await engine.steerQueuedMessage(session.id, message.id)).toMatchObject({
                status: 'invoked', message: { id: message.id, localId: 'accepted-local', invokedAt: 2_000 }
            })
            expect(steer).toHaveBeenCalledTimes(1)
        } finally {
            steer.mockRestore()
            engine.stop()
        }
    })

    it.each(['opencode', 'claude'] as const)('routes a remote %s correction using its original localId', async (flavor) => {
        const { store, engine } = createEngine()
        const steer = spyOn(RpcGateway.prototype, 'steerQueuedMessage').mockResolvedValue({ steered: true })
        try {
            const session = engine.getOrCreateSession(
                `steer-${flavor}`,
                { path: '/tmp/project', host: 'localhost', flavor },
                { requests: {}, completedRequests: {} },
                'default'
            )
            const message = store.messages.addMessage(session.id, { text: 'correction' }, 'original-local')

            expect(await engine.steerQueuedMessage(session.id, message.id)).toEqual({
                status: 'steered', localId: 'original-local'
            })
            expect(steer).toHaveBeenCalledWith(session.id, 'original-local', undefined)
        } finally {
            steer.mockRestore()
            engine.stop()
        }
    })

    it.each(['queued', 'indeterminate'] as const)('does not infer invocation from a failed RPC while the row is %s', async (state) => {
        const { store, engine } = createEngine()
        const session = engine.getOrCreateSession(
            'steer-unconfirmed',
            { path: '/tmp/project', host: 'localhost', flavor: 'opencode' },
            { requests: {}, completedRequests: {} }, 'default'
        )
        const message = store.messages.addMessage(session.id, { text: 'correction' }, 'unconfirmed-local')
        store.messages.setMessagesDeliveryState(session.id, ['unconfirmed-local'], state)
        const steer = spyOn(RpcGateway.prototype, 'steerQueuedMessage').mockRejectedValue(new Error('operation has timed out'))
        try {
            expect(await engine.steerQueuedMessage(session.id, message.id)).toEqual({
                status: 'failed', error: 'operation has timed out', localId: 'unconfirmed-local'
            })
            expect(store.messages.lookupQueuedMessage(session.id, message.id).status).not.toBe('invoked')
        } finally {
            steer.mockRestore()
            engine.stop()
        }
    })

    it('returns the persisted invoked row on a repeated OpenCode steer', async () => {
        const { store, engine } = createEngine()
        const steer = spyOn(RpcGateway.prototype, 'steerQueuedMessage')
        try {
            const session = engine.getOrCreateSession(
                'steer-opencode-invoked',
                { path: '/tmp/project', host: 'localhost', flavor: 'opencode' },
                { requests: {}, completedRequests: {} },
                'default'
            )
            const message = store.messages.addMessage(session.id, { text: 'correction' }, 'original-local')
            store.messages.markMessagesInvoked(session.id, ['original-local'], 2_000)

            expect(await engine.steerQueuedMessage(session.id, 'original-local')).toMatchObject({
                status: 'invoked', message: { id: message.id, localId: 'original-local', invokedAt: 2_000 }
            })
            expect(steer).not.toHaveBeenCalled()
        } finally {
            steer.mockRestore()
            engine.stop()
        }
    })

    it('rejects a locally controlled OpenCode session before invoking the CLI', async () => {
        const { store, engine } = createEngine()
        const steer = spyOn(RpcGateway.prototype, 'steerQueuedMessage')
        try {
            const session = engine.getOrCreateSession(
                'steer-opencode-local',
                { path: '/tmp/project', host: 'localhost', flavor: 'opencode' },
                { requests: {}, completedRequests: {}, controlledByUser: true },
                'default'
            )
            const message = store.messages.addMessage(session.id, { text: 'correction' }, 'original-local')

            expect(await engine.steerQueuedMessage(session.id, message.id)).toEqual({
                status: 'failed', error: 'Steering is only available for remote sessions', localId: null
            })
            expect(steer).not.toHaveBeenCalled()
        } finally {
            steer.mockRestore()
            engine.stop()
        }
    })

    it('rejects every scheduled row, mature ones included, without invoking the CLI', async () => {
        const { store, engine } = createEngine()
        try {
            const session = engine.getOrCreateSession(
                'steer-scheduled',
                { path: '/tmp/project', host: 'localhost', flavor: 'pi' },
                { requests: {}, completedRequests: {} },
                'default'
            )
            // A mature scheduled row: the fire time already passed, but the row
            // is still uninvoked and waiting for the scheduled-FIFO release.
            const message = store.messages.addMessage(
                session.id,
                { text: 'mature scheduled' },
                'mature-local',
                Date.now() - 1_000
            )

            const result = await engine.steerQueuedMessage(session.id, message.id)

            expect(result).toEqual({
                status: 'failed',
                error: 'Scheduled messages cannot be steered',
                localId: 'mature-local'
            })
            // The row must stay queued — untouched by the rejected steer.
            const lookup = store.messages.lookupQueuedMessage(session.id, message.id)
            expect(lookup.status).toBe('queued')
        } finally {
            engine.stop()
        }
    })

    it('honors an Antigravity runtime that explicitly disables steer', async () => {
        const { store, engine } = createEngine()
        const steer = spyOn(RpcGateway.prototype, 'steerQueuedMessage').mockResolvedValue({ steered: true })
        try {
            const session = engine.getOrCreateSession(
                'steer-agy-starting',
                { path: '/tmp/project', host: 'localhost', flavor: 'agy', capabilities: { steering: false } },
                { requests: {}, completedRequests: {} },
                'default'
            )
            const message = store.messages.addMessage(session.id, { text: 'hi' }, 'local-id')

            const result = await engine.steerQueuedMessage(session.id, message.id)

            expect(result).toEqual({
                status: 'failed',
                error: 'The active agent adapter has not advertised steering support',
                localId: null
            })
            expect(steer).not.toHaveBeenCalled()
        } finally {
            steer.mockRestore()
            engine.stop()
        }
    })

    it('rejects unsupported flavors without invoking the CLI', async () => {
        const { store, engine } = createEngine()
        try {
            const session = engine.getOrCreateSession(
                'steer-gemini',
                { path: '/tmp/project', host: 'localhost', flavor: 'gemini' },
                { requests: {}, completedRequests: {} },
                'default'
            )
            const message = store.messages.addMessage(session.id, { text: 'hi' }, 'local-id')

            const result = await engine.steerQueuedMessage(session.id, message.id)

            expect(result).toEqual({
                status: 'failed',
                error: 'The active agent adapter has not advertised steering support',
                localId: null
            })
        } finally {
            engine.stop()
        }
    })

    it('returns pending without consuming or dispatching the same reservation twice', async () => {
        const { store, engine } = createEngine()
        try {
            const session = engine.getOrCreateSession('pending-steer', {
                path: '/tmp/project', host: 'localhost', flavor: 'claude', capabilities: { steering: true }
            }, {}, 'default')
            const message = store.messages.addMessage(session.id, { text: 'long tool boundary' }, 'pending-id')
            let calls = 0
            const rpc = (engine as unknown as { rpcGateway: { steerQueuedMessage: () => Promise<unknown> } }).rpcGateway
            rpc.steerQueuedMessage = async () => {
                calls++
                store.messages.setMessagesDeliveryState(session.id, ['pending-id'], 'dispatching')
                return { steered: false, pending: true }
            }
            expect(await engine.steerQueuedMessage(session.id, message.id)).toEqual({ status: 'pending', localId: 'pending-id' })
            expect(await engine.steerQueuedMessage(session.id, message.id)).toEqual({ status: 'pending', localId: 'pending-id' })
            expect(calls).toBe(1)
            expect(store.messages.getUninvokedLocalMessages(session.id)[0]).toMatchObject({ invokedAt: null, deliveryState: 'indeterminate', deliveryPending: true })
        } finally { engine.stop() }
    })

    it('recovers an abandoned dispatch as unknown after a Hub restart without replaying or consuming it', () => {
        const { store, engine } = createEngine()
        const session = engine.getOrCreateSession('interrupted-steer', { path: '/tmp/project', host: 'localhost', flavor: 'claude' }, {}, 'default')
        store.messages.addMessage(session.id, { text: 'still unconfirmed' }, 'lost-worker')
        store.messages.setMessagesDeliveryState(session.id, ['lost-worker'], 'dispatching')
        engine.stop()
        // The connection layer has not started accepting workers at this point.
        const restarted = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        try {
            expect(store.messages.getUninvokedLocalMessages(session.id)[0]).toMatchObject({ invokedAt: null, deliveryState: 'indeterminate' })
            expect(store.messages.getImmediateQueuedLocalMessages(session.id)).toHaveLength(0)
        } finally { restarted.stop() }
    })
})
