import { expect, it } from 'vitest';
import { agyRuleSuggestions } from './agyRuleSuggestions';

it('marks actual runner rule paths explicitly and keeps paths with spaces intact', () => {
    const response = { success: true, rules: [
        { name: 'review.md', path: '.agents/rules/My Review.md', scope: 'workspace' as const },
        { name: 'global.md', path: '/home/user/.gemini/config/rules/global.md', scope: 'global' as const },
    ] };
    expect(agyRuleSuggestions(response, 'review')).toEqual([expect.objectContaining({
        text: '@rule(".agents/rules/My Review.md")', label: 'review.md', group: 'rules',
        description: '.agents/rules/My Review.md',
    })]);
    expect(agyRuleSuggestions(response, 'rule: global')[0]?.label).toBe('global.md');
    expect(agyRuleSuggestions({ ...response, success: false }, '')).toEqual([]);
});
