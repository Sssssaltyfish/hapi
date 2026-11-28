import type { ModelFilterMatcher } from '@hapi/protocol/modelFilters'

export function matchesModelFilter(id: string | null | undefined, label: string | undefined, matcher?: ModelFilterMatcher): boolean {
    return !matcher || !id || id === 'auto' || id === 'default' || matcher.test(id) || (label !== undefined && matcher.test(label))
}

/** Keep an existing selection visible without silently changing the session. */
export function filterModelOptions<T extends { value: string | null; label: string }>(
    options: T[], matcher?: ModelFilterMatcher, selected?: string | null,
): T[] {
    if (!matcher) return options
    return options.filter(option => option.value === selected || matchesModelFilter(option.value, option.label, matcher))
}
