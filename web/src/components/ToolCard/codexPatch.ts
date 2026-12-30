import { isObject } from '@hapi/protocol'
import { diffFromPatch, diffFromText, parseFileDiffs, type DiffContent } from '@/lib/fileDiff'

export function isCodexPatchTool(name: string) {
    return name === 'CodexPatch' || name === 'CodexDiff'
}

export type PatchFile = {
    path: string
    moveTo?: string
    kind: 'add' | 'delete' | 'update'
    diff?: DiffContent | null
    raw?: string
}

function patchFile(path: string, change: unknown): PatchFile {
    if (!isObject(change)) return { path, kind: 'update' }
    const kind = isObject(change.kind) ? change.kind : change
    const type = kind.type ?? change.kind
    const target = kind.move_path ?? kind.movePath ?? change.move_path ?? change.movePath
    const file: PatchFile = {
        path, kind: type === 'add' || type === 'delete' ? type : 'update',
        moveTo: typeof target === 'string' && target !== path ? target : undefined,
    }
    // App-server additions/deletions contain literal text, even if it looks like a patch.
    const text = change.unified_diff ?? change.content ?? change.diff
    if (typeof text !== 'string') return file
    if (file.kind !== 'update' && typeof change.unified_diff !== 'string') {
        file.diff = file.kind === 'add' ? diffFromText('', text) : diffFromText(text, '')
    } else if (text) {
        file.diff = diffFromPatch(text)
        if (!file.diff) file.raw = text
    }
    return file
}

type PatchData = { entries: Array<[string, unknown]>; files?: PatchFile[] }

// Tool updates replace the input. Share its lazy diff across previews and dialogs
// without retaining inputs after their messages leave the session window.
const patchData = new WeakMap<object, PatchData>()

function readEntries(input: Record<string, unknown>): Array<[string, unknown]> {
    if (Array.isArray(input.changes)) {
        return input.changes.flatMap<[string, unknown]>(change => isObject(change) && typeof change.path === 'string' && change.path
            ? [[change.path, change]] : [])
    }
    return isObject(input.changes) ? Object.entries(input.changes) : []
}

function getPatchData(input: Record<string, unknown>): PatchData {
    let data = patchData.get(input)
    if (!data) {
        data = { entries: readEntries(input) }
        patchData.set(input, data)
    }
    return data
}

// Header lookup is also used for closed groups. Avoid diffing file contents there.
export function patchEntries(input: unknown): Array<[string, unknown]> {
    return isObject(input) ? getPatchData(input).entries : []
}

export function codexPatchFiles(input: unknown): PatchFile[] {
    if (!isObject(input)) return []
    const data = getPatchData(input)
    return data.files ??= isObject(input.changes)
        ? data.entries.map(([path, change]) => patchFile(path, change))
        : parseUnifiedDiff(input)
}

function parseUnifiedDiff(input: Record<string, unknown>): PatchFile[] {
    if (typeof input.unified_diff !== 'string' || !input.unified_diff) return []
    const files = parseFileDiffs(input.unified_diff)
    if (!files.length) return [{ path: '', kind: 'update', raw: input.unified_diff }]
    return files.map(({ oldFileName, newFileName, diff }) => {
        const from = oldFileName === '/dev/null' ? '' : oldFileName?.replace(/^a\//, '')
        const to = newFileName === '/dev/null' ? '' : newFileName?.replace(/^b\//, '')
        return {
            path: from || to || '', moveTo: to && from && to !== from ? to : undefined, diff,
            kind: oldFileName === '/dev/null' ? 'add' : newFileName === '/dev/null' ? 'delete' : 'update',
        }
    })
}

export function patchStats(files: PatchFile[]): string {
    if (!files.some(file => file.diff)) return ''
    const added = files.reduce((n, f) => n + (f.diff?.additions ?? 0), 0)
    const removed = files.reduce((n, f) => n + (f.diff?.deletions ?? 0), 0)
    return ' +' + added + ' −' + removed
}
