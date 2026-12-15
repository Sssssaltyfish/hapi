import { asString, isObject } from '@hapi/protocol'
import type { ToolResult, ToolUse } from './types'

type Fields = Record<string, unknown>

export function codexToolFailed(item: Fields): boolean {
    const status = isObject(item.status) ? item.status.type : item.status
    const exit = item.exitCode ?? item.exit_code
    return ['failed', 'error', 'declined', 'interrupted', 'cancelled', 'canceled'].includes(String(status))
        || Boolean(item.error) || item.success === false
        || (isObject(item.result) && item.result.isError === true)
        || ((item.type === 'commandExecution' || item.type === 'exec_command_end') && typeof exit === 'number' && exit !== 0)
}

// Only interpret untagged result fields after the matching call identifies the tool.
export function codexResultFailed(name: string, result: unknown): boolean {
    if (!isObject(result)) return false
    if (name === 'CodexPatch') return codexToolFailed(result)
    return name.startsWith('mcp__') && result.isError === true
}

export function codexCommandInput(item: Fields): Fields {
    const command = item.command ?? item.cmd ?? item.args
    const cwd = item.cwd ?? item.workingDirectory ?? item.working_directory
    const actions = item.command_actions ?? item.commandActions
    const source = item.command_source ?? item.commandSource ?? item.source
    const approved = item.auto_approved ?? item.autoApproved
    return {
        ...(command != null ? { command } : {}),
        ...(cwd != null ? { cwd } : {}),
        ...(Array.isArray(actions) ? { command_actions: actions } : {}),
        ...(typeof source === 'string' ? { command_source: source } : {}),
        ...(typeof approved === 'boolean' ? { auto_approved: approved } : {}),
    }
}

// A completion snapshot may arrive first, or contain metadata missing at start.
export function mergeCommandInput(start: unknown, end: Fields): Fields {
    if (!isObject(start)) return end
    const input = { ...end, ...start }
    for (const key of Object.keys(end)) {
        if (start[key] == null) input[key] = end[key]
    }
    return input
}

/** Native projections, runner messages and nested agent traces use the same wire parts. */
export function normalizeAgentTool(data: Fields, callId: string, uuid: string): ToolUse | ToolResult {
    if (data.type === 'tool-call') {
        return {
            type: 'tool-call',
            id: callId,
            name: asString(data.name) ?? 'unknown',
            input: data.input,
            description: asString(data.description),
            nativeTitle: asString(data.nativeTitle ?? data.title),
            nativeKind: asString(data.nativeKind ?? data.kind),
            ...('progress' in data ? { progress: data.progress } : {}),
            uuid,
            parentUUID: null
        }
    }

    const output = data.output
    const command = isObject(output) && output.type === 'exec_command_end' ? output : null
    const duration = command?.duration_ms ?? command?.durationMs
    return {
        type: 'tool-result',
        tool_use_id: callId,
        content: output,
        is_error: Boolean(data.is_error) || (command !== null && codexToolFailed(command)),
        ...(command ? { commandExecution: {
            input: codexCommandInput(command),
            ...(typeof duration === 'number' && Number.isFinite(duration) && duration >= 0 ? { durationMs: duration } : {})
        } } : {}),
        uuid,
        parentUUID: null
    }
}
