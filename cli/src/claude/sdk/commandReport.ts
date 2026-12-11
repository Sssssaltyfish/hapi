import { z } from 'zod'
import type { ClaudeLiveReport, CommandReportEntry } from '@hapi/protocol/slashCommands'

// Pick display fields on the runner. MCP configuration and hook commands can contain credentials.
const mcpStatus = z.object({ mcpServers: z.array(z.object({ name: z.string(), status: z.string() })) })
const settings = z.object({ effective: z.object({
    disableAllHooks: z.boolean().optional(),
    hooks: z.record(z.string(), z.array(z.object({
        matcher: z.string().optional(), hooks: z.array(z.object({ type: z.string() })),
    }))).optional(),
}) })

export function claudeReportEntries(command: ClaudeLiveReport, response: unknown): CommandReportEntry[] {
    if (command === 'mcp') {
        return mcpStatus.parse(response).mcpServers.map(server => ({ name: server.name, description: server.status }))
    }
    const { hooks, disableAllHooks } = settings.parse(response).effective
    return Object.entries(hooks ?? {}).flatMap(([event, groups]) => groups.map(group => ({
        name: group.matcher ? `${event} · ${group.matcher}` : event,
        description: [...group.hooks.map(hook => hook.type), ...(disableAllHooks ? ['disabled'] : [])].join(' · '),
    })))
}
