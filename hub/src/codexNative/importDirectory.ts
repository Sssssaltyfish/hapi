import { daemonProjectThreadsPage, type DaemonProject, type NativeProjectPageOptions } from './projects'
import { directoryGroupId, directoryProjectId } from './visibility'
import type { NativeService } from './service'
import { text, type NativeRecord } from './transport'

type Page<T> = { data: T[]; nextCursor: string | null }
type ReadPage<T> = (options: NativeProjectPageOptions) => Promise<Page<T>>
type ImportProject = DaemonProject & { desktopProjectId?: string }
type ImportCursor = { key: string; phase: 'cached' | 'daemon'; after?: string; cursor?: string; global?: boolean }
const cursorPrefix = 'hapi-import-v1:'
export class NativeImportCursorError extends Error {}

function encodeCursor(value: ImportCursor): string {
    return cursorPrefix + Buffer.from(JSON.stringify(value)).toString('base64url')
}
function decodeCursor(cursor: string | undefined, key: string): ImportCursor {
    if (!cursor) return { key, phase: 'cached' }
    // Already-open trees can retain a raw daemon continuation across an update.
    if (!cursor.startsWith(cursorPrefix)) return { key, phase: 'daemon', cursor, global: false }
    try {
        const value = JSON.parse(Buffer.from(cursor.slice(cursorPrefix.length), 'base64url').toString())
        if (value?.key === key && ['cached', 'daemon'].includes(value.phase)
            && (value.after === undefined || typeof value.after === 'string')
            && (value.cursor === undefined || typeof value.cursor === 'string')
            && (value.global === undefined || typeof value.global === 'boolean')) return value
    } catch { /* Report malformed or wrong-bucket continuations consistently. */ }
    throw new NativeImportCursorError('Invalid native import page')
}

/** List Desktop-only groups followed by daemon projects within the same page limit. */
export async function nativeImportProjectsPage(desktopGroups: ImportProject[], options: NativeProjectPageOptions, read: ReadPage<DaemonProject>): Promise<Page<ImportProject>> {
    const key = 'projects', state = decodeCursor(options.cursor, key)
    let data: ImportProject[] = []
    if (state.phase === 'cached') {
        const remaining = desktopGroups.filter(item => !state.after || item.id > state.after)
            .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
        data = remaining.slice(0, options.limit)
        if (remaining.length > data.length) return { data, nextCursor: encodeCursor({ key, phase: 'cached', after: data.at(-1)!.id }) }
        if (data.length === options.limit) return { data, nextCursor: encodeCursor({ key, phase: 'daemon' }) }
    }
    const page = await read({ cursor: state.cursor, limit: options.limit - data.length })
    return {
        data: [...data, ...page.data],
        nextCursor: page.nextCursor ? encodeCursor({ key, phase: 'daemon', cursor: page.nextCursor }) : null,
    }
}

export type NativeImportGroup = { projectId: string | null; desktopProjectId?: string }

/** Keep the daemon's activity order and cursor. Desktop resolves membership only within the requested page. */
export async function nativeImportMembersPage(service: NativeService, group: NativeImportGroup | undefined, options: NativeProjectPageOptions, known: Record<string, NativeRecord>, hasDesktop: boolean) {
    const key = !group ? 'recent' : group.desktopProjectId ? `desktop:${group.desktopProjectId}` : group.projectId ? `project:${group.projectId}` : 'projectless'
    const continuation = decodeCursor(options.cursor, key)
    const { cursor } = continuation
    // Desktop can place an unassigned thread into a canonical project via a worktree.
    const hasInferredMembers = group?.projectId && (hasDesktop || Object.values(known).some(t => !text(t.projectId) && directoryProjectId(t) === group.projectId))
    const global = continuation.global ?? Boolean(hasInferredMembers)
    const page = await daemonProjectThreadsPage(service, global ? undefined : group?.projectId, { limit: options.limit, cursor })
    const rows = group && hasDesktop ? await service.withDesktopWorkspaces(page.data.map(thread =>
        known[String(thread.id)]?.desktopProjectCleared && !text(thread.projectId) ? { ...thread, desktopProjectCleared: true } : thread)) : page.data
    const data = group ? rows.filter(thread => {
        const previous = known[String(thread.id)]
        // If Desktop is temporarily unavailable, keep its last inferred assignment for live directory entries.
        const membership = !Object.hasOwn(thread, 'desktopProject') && !text(thread.projectId) && previous && !text(previous.projectId)
            ? { ...previous, ...thread } : thread
        return group.desktopProjectId ? !directoryProjectId(membership) && directoryGroupId(membership) === group.desktopProjectId
            : (directoryGroupId(membership) ?? null) === group.projectId
    }) : rows
    return { data, nextCursor: page.nextCursor ? encodeCursor({ key, phase: 'daemon', cursor: page.nextCursor, global }) : null }
}
