import type { NativeRequest } from './types'
import { record } from './presentation'

export const COMPUTER_USE_APPROVAL = 'Computer Use'
export const BROWSER_USE_APPROVAL = 'Browser Use'

export type ComputerUsePersist = 'session' | 'always'

export function computerUseScopes(input: unknown): ComputerUsePersist[] {
    const value = record(input).persist
    const offered = Array.isArray(value) ? value : [value]
    if (offered.length > 2 || !offered.every(scope => scope === 'session' || scope === 'always')) return []
    const scopes: ComputerUsePersist[] = ['session', 'always']
    return scopes.filter(scope => offered.includes(scope))
}

/** Desktop requests app and site access using fieldless MCP forms. */
export function computerUseApproval(request: NativeRequest) {
    const { params } = request
    if (request.method !== 'mcpServer/elicitation/request' || params.mode !== 'form') return undefined
    if (params.serverName !== 'node_repl' && params.serverName !== 'cua_repl') return undefined
    const meta = record(params._meta)
    const schema = record(params.requestedSchema)
    if (meta.codex_approval_kind !== 'mcp_tool_call'
        || schema.type !== 'object' || Object.keys(record(schema.properties)).length
        || (Array.isArray(schema.required) && schema.required.length)) return undefined
    const message = params.message
    if (typeof message !== 'string' || !message.trim()) return undefined
    if (meta.connector_id === 'browser-use') {
        const origin = meta.origin
        if (meta.tool_name !== 'access_browser_origin' || typeof origin !== 'string'
            || record(meta.tool_params).origin !== origin
            || !/^https?:\/\//.test(origin) || !URL.canParse(origin) || new URL(origin).origin !== origin) return undefined
        return { origin, message, persist: computerUseScopes(meta) }
    }
    if (meta.connector_id !== 'computer-use') return undefined
    const app = record(meta.tool_params).app
    if (typeof app !== 'string' || !app) return undefined
    const audio = app === 'computer-audio' || meta.tool_name === 'start_audio_recording'
    const persist = computerUseScopes(meta).filter(scope => !audio || scope !== 'always')
    return { app, message, persist }
}
