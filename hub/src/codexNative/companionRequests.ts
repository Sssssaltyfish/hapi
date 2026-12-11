import type { Session } from '@hapi/protocol'
import { z } from 'zod'
import { record, type NativeRequest } from './transport'

const tools = new Map([
    ['item/tool/requestUserInput', 'request_user_input'],
    ['item/commandExecution/requestApproval', 'CodexBash'],
    ['item/fileChange/requestApproval', 'CodexPatch'],
])

export function companionRequests(requests: NativeRequest[]) {
    const result: NonNullable<NonNullable<Session['agentState']>['requests']> = Object.create(null)
    for (const request of requests) {
        const tool = tools.get(request.method)
        if (!tool) continue
        const args = record(request.params)
        result[String(request.id)] = {
            tool,
            toolCallId: typeof args.itemId === 'string' ? 'native:' + args.itemId : String(request.id),
            arguments: args,
            ...(typeof args.createdAt === 'number' ? { createdAt: args.createdAt } : {}),
        }
    }
    return result
}

const choices = z.array(z.string())
const answer = z.object({
    answers: z.record(z.string(), z.union([choices, z.object({ answers: choices })])),
}).strict()
const approval = z.object({ decision: z.enum(['approved', 'approved_for_session']).optional() }).strict()
const denial = z.object({ decision: z.enum(['denied', 'abort']).optional() }).strict()

export function companionDecision(request: NativeRequest, allow: boolean, body: unknown) {
    if (!tools.has(request.method)) return undefined
    if (request.method === 'item/tool/requestUserInput') {
        if (!allow) return { answers: {} }
        const data = answer.safeParse(body)
        if (!data.success) return undefined
        return { answers: Object.fromEntries(Object.entries(data.data.answers)
            .map(([id, value]) => [id, Array.isArray(value) ? { answers: value } : value])) }
    }
    const parsed = (allow ? approval : denial).safeParse(body)
    if (!parsed.success) return undefined
    const decision = parsed.data.decision
    return { decision: allow ? decision === 'approved_for_session' ? 'acceptForSession' : 'accept'
        : decision === 'abort' ? 'cancel' : 'decline' }
}
