import type { SlashCommandsResponse } from '@/types/api';
import type { Suggestion } from '@/hooks/useActiveSuggestions';

/** Values are paths advertised by this session's runner, never browser paths. */
export function agyRuleSuggestions(response: SlashCommandsResponse, search: string): Suggestion[] {
    const query = search.toLowerCase().replace(/^rule:?\s*/, '');
    return (response.success ? response.rules ?? [] : [])
        .filter(rule => `${rule.name} ${rule.path}`.toLowerCase().includes(query))
        .slice(0, 50).map(rule => ({
            key: `agy-rule:${rule.path}`,
            text: `@rule(${JSON.stringify(rule.path)})`,
            label: rule.name,
            description: rule.path,
            group: 'rules',
        }));
}
