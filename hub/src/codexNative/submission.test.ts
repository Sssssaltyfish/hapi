import { expect, test } from 'bun:test'
import type { NativeService } from './service'
import { submitNativeMessage } from './submission'
import type { NativeRecord } from './transport'

const input = [{ type: 'text', text: 'same text', text_elements: [] }]
function fixture(runtime = 'idle') {
    const history: NativeRecord[] = []
    const queue: NativeRecord[] = []
    const writes: string[] = []
    let loseResponse = false
    const native = {
        items: async () => ({ data: history }),
        isCreatingEmpty: () => false,
        resumeQueuedThread: async () => { writes.push('resume') },
        control: async (_thread: string, method: string, params: NativeRecord) => {
            if (method === 'thread/read') return { thread: { status: { type: runtime } } }
            if (method === 'thread/queue/list') return { data: queue }
            if (method === 'thread/turns/list') return { data: [{ status: 'completed' }] }
            writes.push(method)
            if (loseResponse) throw new Error('Native connection closed')
            if (method === 'thread/queue/add') return { queuedSubmission: { id: 'submitted', ...params } }
            return { turnId: params.expectedTurnId }
        },
    } as unknown as NativeService
    return { native, history, queue, writes, loseResponse: () => { loseResponse = true } }
}

test('concurrent and later HTTP replays share the native acceptance after its queue entry disappeared', async () => {
    const { native, writes } = fixture()
    const send = (id: string) => submitNativeMessage(native, 'thread', input, id)
    await Promise.all([send('one'), send('one')])
    expect((await send('one')).accepted).toBe(true)
    await send('different-client')
    expect(writes).toEqual(['thread/queue/add', 'thread/queue/add'])
    expect(() => submitNativeMessage(native, 'thread', [{ type: 'text', text: 'changed' }], 'one')).toThrow('different input')
})

test('fresh Hub recognizes accepted input and never resends a matching queued row during promotion', async () => {
    const { native, history, queue, writes } = fixture()
    const old = { id: 'history-id', clientId: 'one', content: input, type: 'userMessage' }
    history.push({ turnId: 'running', item: old })
    queue.push({ id: 'queued-id', clientUserMessageId: 'one', input })
    await submitNativeMessage(native, 'thread', input, 'one')
    await submitNativeMessage(native, 'thread', input, 'one', 'running', 'promote')
    expect(writes).toEqual([])
    await submitNativeMessage(native, 'thread', input, 'other-id', 'running')
    expect(writes).toEqual(['turn/steer'])
})

test('only a rejected follow-up can start a new turn, with the original client ID', async () => {
    const { native, writes } = fixture()
    const control = native.control.bind(native)
    native.control = async (thread, method, params) => {
        if (method === 'turn/steer') throw Object.assign(new Error('no active turn to steer'), { code: -32600 })
        if (method === 'thread/queue/add') expect(params.clientUserMessageId).toBe('draft')
        return control(thread, method, params)
    }
    const send = () => submitNativeMessage(native, 'thread', input, 'draft', 'done', 'followUp')
    await send()
    await send()
    await expect(submitNativeMessage(native, 'thread', input, 'question', 'done')).rejects.toThrow('no active turn')
    await expect(submitNativeMessage(native, 'thread', input, 'queued', 'done', 'promote')).rejects.toThrow('no active turn')
    expect(writes).toEqual(['thread/queue/add'])
})

test('reconciling a lost queue receipt wakes the thread without resending', async () => {
    const { native, queue, writes, loseResponse } = fixture('notLoaded')
    const send = () => submitNativeMessage(native, 'thread', input, 'lost')
    loseResponse()
    await expect(send()).rejects.toThrow('closed')
    queue.push({ clientUserMessageId: 'lost', input })
    expect(await send()).toEqual({ accepted: true })
    expect(writes).toEqual(['thread/queue/add', 'resume'])
})

test('a pending steer in the initial snapshot is rechecked on the next replay', async () => {
    const { native, history, writes } = fixture()
    const item = { type: 'steeringUserMessage', id: 'item', clientId: 'existing', status: 'pending', content: input }
    history.push({ item })
    await expect(submitNativeMessage(native, 'thread', input, 'existing', 'turn')).rejects.toThrow('unconfirmed')
    item.status = 'accepted'
    expect(await submitNativeMessage(native, 'thread', input, 'existing', 'turn')).toEqual({ accepted: true })
    expect(writes).toEqual([])
})

test('unknown dispatch outcome remains held until the same accepted native client ID appears', async () => {
    const { native, history, loseResponse, writes } = fixture()
    loseResponse()
    const send = () => submitNativeMessage(native, 'thread', input, 'lost', 'turn')
    await expect(send()).rejects.toThrow('closed')
    history.push({ item: { id: 'different-item', clientId: 'lost', type: 'steeringUserMessage', status: 'pending', content: input } })
    await expect(send()).rejects.toThrow('unconfirmed')
    history.push({ item: { id: 'accepted-item', clientId: 'lost', type: 'steeringUserMessage', status: 'accepted', content: input } })
    expect(await send()).toEqual({ accepted: true })
    expect(writes).toEqual(['turn/steer'])
})
