import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { listAgyRules, resolveAgyRuleReferences } from './agyRules';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

it('lists real workspace, parent, legacy and global rules without traversing below the cwd', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hapi-agy-rules-')); roots.push(root);
    const repo = join(root, 'repo'), cwd = join(repo, 'project'), home = join(root, 'home');
    await Promise.all([
        mkdir(join(repo, '.git'), { recursive: true }),
        mkdir(join(cwd, '.agents/rules'), { recursive: true }),
        mkdir(join(cwd, '.agent/rules'), { recursive: true }),
        mkdir(join(cwd, 'nested/.agents/rules'), { recursive: true }),
        mkdir(join(home, '.gemini/config/rules'), { recursive: true }),
    ]);
    await Promise.all([
        writeFile(join(repo, 'AGENTS.md'), 'Parent rule'),
        writeFile(join(cwd, '.agents/rules/review.md'), '---\ntrigger: manual\n---\nReview actual changes'),
        writeFile(join(cwd, '.agent/rules/legacy.md'), 'Legacy'),
        writeFile(join(cwd, 'nested/.agents/rules/hidden.md'), 'Not in cwd scope'),
        writeFile(join(home, '.gemini/config/rules/global.md'), 'Global'),
    ]);
    const rules = await listAgyRules(cwd, home);
    expect(rules.map(rule => rule.path)).toEqual(expect.arrayContaining([
        '../AGENTS.md', '.agents/rules/review.md', '.agent/rules/legacy.md', join(home, '.gemini/config/rules/global.md'),
    ]));
    expect(rules.some(rule => rule.name === 'hidden.md')).toBe(false);
    const prompt = await resolveAgyRuleReferences('Apply @rule(".agents/rules/review.md")', cwd);
    expect(prompt).toContain('Rule: .agents/rules/review.md');
    expect(prompt).toContain('Review actual changes');
    await expect(resolveAgyRuleReferences('Apply @rule("../private.txt")', cwd)).rejects.toThrow('no longer available');
});

it.skipIf(process.platform === 'win32')('rejects a rule symlink escaping its supported workspace scope', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hapi-agy-rule-link-')); roots.push(root);
    const cwd = join(root, 'repo');
    await mkdir(join(cwd, '.git'), { recursive: true });
    await mkdir(join(cwd, '.agents/rules'), { recursive: true });
    await writeFile(join(root, 'outside.md'), 'Outside workspace');
    await symlink(join(root, 'outside.md'), join(cwd, '.agents/rules/escape.md'));
    expect((await listAgyRules(cwd, join(root, 'home'))).some(rule => rule.name === 'escape.md')).toBe(false);
    await expect(resolveAgyRuleReferences('@rule(".agents/rules/escape.md")', cwd)).rejects.toThrow('no longer available');
});

it('does not list ancestor rules when the session is outside a repository', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hapi-agy-rule-root-')); roots.push(root);
    const cwd = join(root, 'workspace');
    await mkdir(cwd);
    await writeFile(join(root, 'AGENTS.md'), 'Unrelated parent');
    await writeFile(join(cwd, 'GEMINI.md'), 'Current workspace');
    const rules = await listAgyRules(cwd, join(root, 'home'));
    expect(rules.map(rule => rule.path)).toEqual(['GEMINI.md']);
});
