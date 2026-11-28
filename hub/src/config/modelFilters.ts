/** Legacy rules matched substrings unless a wildcard anchored the entire pattern. */
export function modelFilterSource(value: string | string[]): string {
    if (typeof value === 'string') return value
    const rules = value.map(pattern => {
        const parts = pattern.trim().split(/\*+/)
        const literal = parts.map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        if (parts.length === 1) return literal[0]
        const start = parts[0] ? '^' : ''
        const end = parts.at(-1) ? '$' : ''
        return start + literal.filter(Boolean).join('.*') + end
    })
    return rules.includes('') ? '' : rules.join('|')
}
