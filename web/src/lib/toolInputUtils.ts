import { isObject } from '@hapi/protocol'

export function getInputString(input: unknown, key: string): string | null {
    if (!isObject(input)) return null
    const value = input[key]
    return typeof value === 'string' ? value : null
}

export function getInputStringAny(input: unknown, keys: string[]): string | null {
    for (const key of keys) {
        const value = getInputString(input, key)
        if (value) return value
    }
    return null
}

/** Resolve shell input the same way for summaries, previews and detail views. */
export function getTerminalCommand(input: unknown): string | null {
    if (!isObject(input)) return null
    const direct = getInputStringAny(input, ['command', 'cmd', 'commandLine', 'command_line'])
    if (direct) return direct
    for (const argv of [input.command, input.cmd]) {
        if (Array.isArray(argv) && argv.length && argv.every(part => typeof part === 'string')) {
            return argv.join(' ')
        }
    }
    return null
}

export function truncate(text: string, maxLen: number): string {
    if (text.length <= maxLen) return text
    return text.slice(0, maxLen - 3) + '...'
}
