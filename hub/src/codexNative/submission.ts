import { createHash } from 'node:crypto'
import type { NativeService } from './service'
import { nativeQueuePages, queueNativeInput, scheduleQueuedInput } from './queueInput'
import { record, type NativeRecord } from './transport'
import { canonicalJson } from '../push-native/envelope'

type Receipt = {
    threadId: string
    fingerprint: string
    expiresAt: number
    pending?: Promise<NativeRecord>
    accepted?: NativeRecord
    attempted: boolean
}

// A receipt belongs to one daemon/namespace. Keep IDs across ordinary HTTP/SSE
// reconnects, without retaining the message body or building a second queue.
const receipts = new WeakMap<NativeService, Map<string, Receipt>>()
const receiptLifetime = 15 * 60_000
const capacity = 1024

export class NativeSubmissionConflict extends Error {}

type Observed = { fingerprint: string; status: 'queued' | 'pending' | 'accepted' }
type Evidence = Map<string, Observed | 'conflict'>
type ThreadRead = { expiresAt: number; read: Promise<Evidence> }
const threadReads = new WeakMap<NativeService, Map<string, ThreadRead>>()

function digest(input: unknown): string {
    return createHash('sha256').update(canonicalJson(input)).digest('hex')
}

async function readEvidence(native: NativeService, threadId: string, includeQueue: boolean): Promise<Evidence> {
    const seen: Evidence = new Map()
    const observe = (clientId: unknown, input: unknown, status: Observed['status']) => {
        if (typeof clientId !== 'string' || !Array.isArray(input)) return
        const fingerprint = digest(input)
        const prior = seen.get(clientId)
        if (prior === 'conflict' || (prior && prior.fingerprint !== fingerprint)) seen.set(clientId, 'conflict')
        else if (!prior || status === 'accepted') seen.set(clientId, { fingerprint, status })
    }
    const readQueue = async () => {
        if (!includeQueue) return
        for await (const page of nativeQueuePages(native, threadId)) {
            for (const row of page) observe(row.clientUserMessageId, row.input, 'queued')
        }
    }
    const [history] = await Promise.all([native.items(threadId, { limit: 16, sortDirection: 'desc' }), readQueue()])
    const entries = record(history).data
    if (!Array.isArray(entries)) throw new Error('Invalid native submission readback')
    for (const entry of entries) {
        const item = record(record(entry).item)
        if (item.type === 'userMessage' || (item.type === 'steeringUserMessage' && (item.status === 'accepted' || item.status === 'pending'))) {
            observe(item.clientId ?? item.clientUserMessageId, item.content ?? item.input,
                item.status === 'pending' ? 'pending' : 'accepted')
        }
    }
    return seen
}

// Seed once when this Hub first serves a thread. Subsequent fresh IDs need no
// history RPC. A lost reply or explicit promotion always reads current evidence.
function initialEvidence(native: NativeService, threadId: string): Promise<Evidence> {
    let threads = threadReads.get(native)
    if (!threads) threadReads.set(native, threads = new Map())
    const cached = threads.get(threadId)
    if (cached && cached.expiresAt > Date.now()) return cached.read
    if (cached) threads.delete(threadId)
    if (threads.size >= 64) threads.delete(threads.keys().next().value!)
    const read = native.isCreatingEmpty(threadId) ? Promise.resolve(new Map() as Evidence) : readEvidence(native, threadId, true)
    threads.set(threadId, { expiresAt: Date.now() + receiptLifetime, read })
    void read.catch(() => { if (threads.get(threadId)?.read === read) threads.delete(threadId) })
    return read
}

/** Coalesce replays of a submitted client ID. Explicitly promoting a queued row
 * is a separate action: a queue receipt alone cannot confirm active-turn delivery. */
export function submitNativeMessage(native: NativeService, threadId: string, input: NativeRecord[], clientId: string,
    expectedTurnId?: string, mode: 'strict' | 'promote' | 'followUp' = 'strict'): Promise<NativeRecord> {
    const promote = mode === 'promote'
    let saved = receipts.get(native)
    if (!saved) receipts.set(native, saved = new Map())
    const key = JSON.stringify([threadId, clientId, promote])
    const now = Date.now()
    const fingerprint = digest(input)
    for (const [id, entry] of saved) if (!entry.pending && entry.expiresAt <= now) saved.delete(id)
    let receipt = saved.get(key)
    if (receipt && receipt.fingerprint !== fingerprint) throw new NativeSubmissionConflict('The native message ID has different input')
    if (receipt?.pending) return receipt.pending
    if (receipt?.accepted) return Promise.resolve(receipt.accepted)
    if (!receipt) {
        if (saved.size >= capacity) {
            const oldest = [...saved].find(([, entry]) => !entry.pending && entry.accepted)
            if (!oldest) throw new Error('Too many unconfirmed native submissions')
            saved.delete(oldest[0])
            threadReads.get(native)?.delete(oldest[1].threadId)
        }
        receipt = { threadId, fingerprint, expiresAt: now + receiptLifetime, attempted: false }
        saved.set(key, receipt)
    }
    const current = receipt
    current.pending = (async () => {
        const evidence = promote || current.attempted
            ? await readEvidence(native, threadId, !promote) : await initialEvidence(native, threadId)
        const found = evidence.get(clientId)
        if (found === 'conflict' || (found && found.fingerprint !== fingerprint)) {
            throw new NativeSubmissionConflict('The native message ID has different input')
        }
        if (found?.status === 'queued') {
            // A lost queue/add reply can leave input persisted but unscheduled.
            // Recheck cached evidence before waking a possibly unrelated queue.
            return scheduleQueuedInput(native, threadId, current.attempted ? undefined : clientId)
        }
        if (found?.status === 'accepted') return { accepted: true }
        if (found?.status === 'pending') {
            // Preserve the hold so the next attempt checks the daemon again.
            current.attempted = true
            throw new NativeSubmissionConflict('Native input is still unconfirmed')
        }
        if (current.attempted) throw new NativeSubmissionConflict('Native input is unconfirmed. Check the conversation before resending.')
        current.attempted = true
        try {
            if (!expectedTurnId) return await queueNativeInput(native, threadId, input, clientId)
            try {
                const result = record(await native.control(threadId, 'turn/steer', { input, clientUserMessageId: clientId, expectedTurnId }))
                return { ...result, accepted: true }
            } catch (error) {
                // Only a definitive turn mismatch permits redelivery. Promotion
                // already has a queued row, and an async question is turn-bound.
                const message = record(error).message
                if (mode !== 'followUp' || record(error).code !== -32600 || typeof message !== 'string' ||
                    !(message === 'no active turn to steer' || message.startsWith('expected active turn id `'))) throw error
                return await queueNativeInput(native, threadId, input, clientId)
            }
        } catch (error) {
            if (typeof record(error).code === 'number') current.attempted = false
            throw error
        }
    })().then((result: NativeRecord) => {
        // The full queue/add response can contain the input/attachments; replays
        // only need acceptance, the steer target and any post-acceptance error.
        current.accepted = { accepted: true, ...(result.turnId ? { turnId: result.turnId } : {}),
            ...(result.startError ? { startError: result.startError } : {}) }
        return result
    }).catch(error => {
        // A daemon JSON-RPC rejection is definitive. A dropped response after a
        // write is ambiguous, so replays only reconcile the native evidence.
        if (!current.attempted) saved.delete(key)
        throw error
    }).finally(() => { current.pending = undefined })
    return current.pending
}
