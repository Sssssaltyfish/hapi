import type { NativeRequest } from './types'
import { record } from './presentation'

export const COMPUTER_USE_APPROVAL = 'Computer Use'

export type ComputerUsePersist = 'session' | 'always'

export function computerUseScopes(input: unknown): ComputerUsePersist[] {
    const value = record(input).persist
    const offered = Array.isArray(value) ? value : [value]
    if (offered.length > 2 || !offered.every(scope => scope === 'session' || scope === 'always')) return []
    const scopes: ComputerUsePersist[] = ['session', 'always']
    return scopes.filter(scope => offered.includes(scope))
}

/** The Windows Computer Use helper asks for app access using a fieldless MCP form. */
export function computerUseApproval(request: NativeRequest) {
    const { params } = request
    if (request.method !== 'mcpServer/elicitation/request' || params.mode !== 'form') return undefined
    if (params.serverName !== 'node_repl' && params.serverName !== 'cua_repl') return undefined
    const meta = record(params._meta)
    const schema = record(params.requestedSchema)
    if (meta.connector_id !== 'computer-use' || meta.codex_approval_kind !== 'mcp_tool_call'
        || schema.type !== 'object' || Object.keys(record(schema.properties)).length
        || (Array.isArray(schema.required) && schema.required.length)) return undefined
    const app = record(meta.tool_params).app
    if (typeof app !== 'string' || !app || typeof params.message !== 'string' || !params.message.trim()) return undefined
    const audio = app === 'computer-audio' || meta.tool_name === 'start_audio_recording'
    const persist = computerUseScopes(meta).filter(scope => !audio || scope !== 'always')
    return { app, message: params.message, persist }
}
