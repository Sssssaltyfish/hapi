import { access, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { readBoundedRegularFile } from '@/modules/common/generatedImages';

export type AgyRule = { name: string; path: string; scope: 'workspace' | 'global' };

/** Actual locations documented at https://antigravity.google/docs/rules. */
export async function listAgyRules(directory: string, home = homedir()): Promise<AgyRule[]> {
    const candidates: Array<{ path: string; root: string; scope: AgyRule['scope'] }> = [];
    const addScope = async (root: string, scope: AgyRule['scope']) => {
        const files = scope === 'global'
            ? ['AGENTS.md', 'GEMINI.md', 'config/AGENTS.md', 'config/GEMINI.md']
            : ['AGENTS.md', 'GEMINI.md', '.agents/AGENTS.md', '.agents/GEMINI.md'];
        candidates.push(...files.map(file => ({ path: join(root, file), root, scope })));
        const folders = scope === 'global' ? ['config/rules'] : ['.agents/rules', '.agent/rules'];
        for (const folder of folders) {
            const entries = await readdir(join(root, folder), { withFileTypes: true }).catch(() => []);
            candidates.push(...entries.filter(entry => entry.isFile() && entry.name.endsWith('.md'))
                .map(entry => ({ path: join(root, folder, entry.name), root, scope })));
        }
    };
    const ancestors: string[] = [];
    let repositoryFound = false;
    for (let root = resolve(directory);; root = dirname(root)) {
        ancestors.push(root);
        if (await access(join(root, '.git')).then(() => true, () => false)) { repositoryFound = true; break; }
        if (dirname(root) === root) break;
    }
    // A non-repository session has only its explicitly selected workspace.
    for (const root of repositoryFound ? ancestors : [resolve(directory)]) await addScope(root, 'workspace');
    await addScope(join(home, '.gemini'), 'global');
    const result: AgyRule[] = [];
    const seen = new Set<string>();
    for (const candidate of candidates) {
        const actual = await realpath(candidate.path).catch(() => null);
        if (!actual || seen.has(actual)) continue;
        const actualRoot = await realpath(candidate.root).catch(() => null);
        if (!actualRoot || !within(actualRoot, actual)) continue;
        const file = await stat(actual).catch(() => null);
        if (!file?.isFile() || file.size > 24_000) continue;
        seen.add(actual);
        result.push({ name: basename(candidate.path), path: candidate.scope === 'workspace'
            ? relative(directory, candidate.path).replaceAll('\\', '/') : candidate.path,
            scope: candidate.scope });
    }
    return result;
}

export async function resolveAgyRuleReferences(message: string, directory: string): Promise<string> {
    const matches = [...message.matchAll(/@rule\(("(?:\\.|[^"\\])*")\)/g)];
    if (!matches.length) return message;
    const catalog = await listAgyRules(directory);
    const contents: string[] = [];
    const seen = new Set<string>();
    for (const match of matches) {
        const path: unknown = JSON.parse(match[1]!);
        const rule = catalog.find(candidate => candidate.path === path);
        if (!rule) throw new Error('A selected AGY rule is no longer available. Remove or reselect it.');
        if (seen.has(rule.path)) continue;
        seen.add(rule.path);
        const selected = resolve(directory, rule.path);
        const actual = await realpath(selected);
        const data = await readBoundedRegularFile(actual, 24_000);
        // Revalidate the supported-scope catalog after reading; a replaced
        // symlink or moved rule must never be forwarded as trusted selection.
        const current = await listAgyRules(directory);
        if (!current.some(candidate => candidate.path === rule.path) || await realpath(selected) !== actual) {
            throw new Error('A selected AGY rule changed while reading. Reselect it.');
        }
        contents.push(`Rule: ${rule.path}\n${data.toString('utf8')}`);
    }
    return `${message}\n\n## Selected rules\n${contents.join('\n\n')}`;
}

function within(root: string, path: string): boolean {
    const child = relative(root, path);
    return child === '' || (child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child));
}
