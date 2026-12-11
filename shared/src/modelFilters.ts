import { RE2JS } from 're2js'

/** Both the editor and the Hub enforce the same limits before a rule can be saved. */
export function parseModelFilter(source: string | undefined) {
    if (!source) return {}
    if (source.length > 256) return { error: 'length' as const }
    try {
        const matcher = RE2JS.compile(source, RE2JS.CASE_INSENSITIVE)
        if (matcher.programSize() > 512) return { error: 'complexity' as const }
        return { matcher }
    } catch {
        return { error: 'syntax' as const }
    }
}

export type ModelFilterMatcher = Pick<RE2JS, 'test'>
