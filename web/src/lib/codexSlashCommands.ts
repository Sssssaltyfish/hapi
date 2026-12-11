import {
    AGY_REPORT_COMMANDS,
    isAgyReportCommand,
    type AgyReportCommand,
    type ClaudeLiveReport,
    getBuiltinSlashCommands as providerCommands,
    mergeSlashCommands
} from '@hapi/protocol/slashCommands'
export { mergeSlashCommands }

export type CommandReport = { provider: 'agy'; command: AgyReportCommand } | { provider: 'claude'; command: 'skills' | 'agents' | ClaudeLiveReport }

export function getSessionCommandAction(provider: string | null | undefined, name: string) {
    if (provider !== 'agy' && provider !== 'claude') return
    if (name === 'diff') return { tab: 'changes' } as const
    if (provider === 'agy') {
        if (name === 'artifact') return { tab: 'artifacts' } as const
        if (isAgyReportCommand(name)) return { report: { provider, command: name } } as const
    } else if (name === 'skills' || name === 'agents' || name === 'hooks' || name === 'mcp') {
        return { report: { provider, command: name } } as const
    }
    return undefined
}

export function getBuiltinSlashCommands(agent: string) {
    const commands = providerCommands(agent)
    if (agent === 'agy') commands.push(
        { name: 'artifact', description: 'Open this conversation’s artifacts', source: 'builtin' },
        ...Object.entries(AGY_REPORT_COMMANDS).map(([name, description]) => ({ name, description, source: 'builtin' as const })),
    )
    if (agent === 'agy') commands.push({ name: 'diff', description: 'View current workspace changes', source: 'builtin' })
    return commands
}
