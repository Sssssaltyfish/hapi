import {
    AGY_REPORT_COMMANDS,
    getBuiltinSlashCommands as providerCommands,
    mergeSlashCommands
} from '@hapi/protocol/slashCommands'
export { mergeSlashCommands }

export function getBuiltinSlashCommands(agent: string) {
    const commands = providerCommands(agent)
    if (agent === 'agy') commands.push(
        { name: 'artifact', description: 'Open this conversation’s artifacts', source: 'builtin' },
        { name: 'diff', description: 'View current workspace changes', source: 'builtin' },
        ...Object.entries(AGY_REPORT_COMMANDS).map(([name, description]) => ({ name, description, source: 'builtin' as const })),
    )
    return commands
}
