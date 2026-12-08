import { describe, expect, it } from 'vitest'
import { getPermissionModesForFlavor } from '@hapi/protocol/modes'
import {
    getBuiltinSlashCommands,
    getSessionCommandAction,
    mergeSlashCommands
} from './codexSlashCommands'

describe('getBuiltinSlashCommands', () => {
    it('opens Claude inspection commands locally and leaves other providers’ commands to their own handlers', () => {
        expect(getSessionCommandAction('claude', 'agents')).toEqual({ report: { provider: 'claude', command: 'agents' } })
        expect(getSessionCommandAction('claude', 'skills')).toEqual({ report: { provider: 'claude', command: 'skills' } })
        expect(getSessionCommandAction('claude', 'diff')).toEqual({ tab: 'changes' })
        expect(getSessionCommandAction('codex', 'agents')).toBeUndefined()
    })

    it('exposes HAPI-supported codex built-ins in remote web mode', () => {
        expect(getBuiltinSlashCommands('codex').map((command) => command.name)).toEqual(expect.arrayContaining([
            'clear',
            'compact',
            'goal',
            'plan',
            'status',
            'execute',
            'effort',
            'permission',
        ]))
    })

    it('offers Cursor compression and the runner commands before provider discovery', () => {
        expect(getBuiltinSlashCommands('cursor').map((command) => command.name)).toEqual(
            ['compress', 'usage', 'approve']
        )
    })

    it('keeps pi builtins as its own list (no Claude fallback)', () => {
        const commands = getBuiltinSlashCommands('pi')
        expect(commands.length).toBeGreaterThan(0)
        expect(commands.map((command) => command.name)).not.toContain('clear')
        expect(commands.map((command) => command.name)).toContain('compact')
    })

    it('offers only the portable runner commands before Kimi publishes its catalog', () => {
        expect(getBuiltinSlashCommands('kimi').map((command) => command.name)).toEqual(['usage', 'approve'])
    })

    it('includes debug only in Cursor permission modes', () => {
        expect(getPermissionModesForFlavor('cursor')).toContain('debug')
        expect(getPermissionModesForFlavor('claude')).not.toContain('debug')
    })
})

describe('mergeSlashCommands', () => {
    it('replaces the offline Cursor entry with the advertised command while retaining runner fallbacks', () => {
        const fallback = getBuiltinSlashCommands('cursor')
        const native = { name: 'compress', description: 'Compress the active session', source: 'plugin' } as const
        const commands = mergeSlashCommands([...fallback, ...fallback.filter(command => command.name !== 'compress'), native])

        expect(commands.filter(command => command.name === 'compress')).toEqual([native])
        expect(commands.filter(command => command.source === 'builtin').map(command => command.name)).toEqual(['usage', 'approve'])
    })

    it('lets custom commands override same-name built-ins', () => {
        const commands = mergeSlashCommands([
            { name: 'clear', source: 'builtin' },
            { name: 'compact', source: 'builtin' },
            { name: 'clear', source: 'project', content: 'project clear prompt' }
        ])

        expect(commands).toEqual([
            { name: 'compact', source: 'builtin' },
            { name: 'clear', source: 'project', content: 'project clear prompt' }
        ])
    })

    it('keeps API-provided built-ins while de-duplicating by name', () => {
        const commands = mergeSlashCommands([
            { name: 'clear', source: 'builtin' },
            { name: 'status', source: 'builtin' },
            { name: 'help', source: 'builtin' },
            { name: 'status', source: 'builtin', description: 'Captured status' },
            { name: 'project-only', source: 'project', content: 'Project prompt' }
        ])

        expect(commands).toEqual([
            { name: 'clear', source: 'builtin' },
            { name: 'help', source: 'builtin' },
            { name: 'status', source: 'builtin', description: 'Captured status' },
            { name: 'project-only', source: 'project', content: 'Project prompt' }
        ])
    })

})
