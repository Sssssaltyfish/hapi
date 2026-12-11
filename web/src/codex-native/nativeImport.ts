import type { ApiClient } from '@/api/client'
import type { NativeRecord } from './types'
export { isNativeBackgroundThread } from '@hapi/protocol/codexNativeVisibility'

export type NativeImportSelection = { endpointId: string; kind: 'thread' | 'project' | 'desktop-project' | 'projectless' | 'background'; id: string; name: string }
export const nativeImportSelectionKey = (value: NativeImportSelection) => JSON.stringify([value.endpointId, value.kind, value.id])

export function nativeImportTitle(thread: NativeRecord): string {
    for (const key of ['name', 'threadName', 'title', 'preview', 'id']) if (typeof thread[key] === 'string' && thread[key]) return thread[key] as string
    return ''
}

/** Pagination is performed only after the explicit Import action, and stops between requests. */
export async function importNativeSelection(api: ApiClient, selections: NativeImportSelection[], stopped: () => boolean, progress: (count: number) => void) {
    const endpoints = new Map<string, { visible: Set<string>; hidden: Set<string>; added: Set<string> }>()
    const update = (endpointId: string, result: Awaited<ReturnType<ApiClient['updateCodexNativeVisibility']>>) => {
        const state = endpoints.get(endpointId)!
        for (const id of result.visibility.threadIds) if (!state.visible.has(id)) state.added.add(id)
        state.visible = new Set(result.visibility.threadIds)
        state.hidden = new Set(result.visibility.hiddenThreadIds)
        progress([...endpoints.values()].reduce((sum, entry) => sum + entry.added.size, 0))
    }
    for (const selection of selections) {
        if (stopped()) break
        let state = endpoints.get(selection.endpointId)
        if (!state) {
            const visibility = await api.getCodexNativeVisibility(selection.endpointId)
            state = { visible: new Set(visibility.threadIds), hidden: new Set(visibility.hiddenThreadIds), added: new Set() }
            endpoints.set(selection.endpointId, state)
        }
        if (stopped()) break
        if (selection.kind === 'thread') {
            if (state.visible.has(selection.id)) continue
            update(selection.endpointId, await api.updateCodexNativeVisibility(selection.endpointId, { action: 'track-thread', threadId: selection.id }))
        } else if (selection.kind === 'project') {
            let result = await api.updateCodexNativeVisibility(selection.endpointId, { action: 'track-project', projectId: selection.id })
            const seen = new Set<string>()
            while (true) {
                const project = result.visibility.projects.find(project => project.id === selection.id)
                if (!project) throw new Error('The workspace is no longer selected. Import it again to continue.')
                update(selection.endpointId, result)
                if (project.complete) break
                if (stopped()) break
                if (!project.nextCursor || seen.has(project.nextCursor)) throw new Error('Import paused before completing this workspace. Try again to continue.')
                seen.add(project.nextCursor)
                result = await api.updateCodexNativeVisibility(selection.endpointId, { action: 'discover-project', projectId: selection.id })
            }
        } else {
            let cursor: string | undefined
            const cursors = new Set<string>(), threads = new Set<string>()
            do {
                if (stopped()) break
                const page = selection.kind === 'background'
                    ? await api.listCodexNativeBackgroundThreads(selection.endpointId, cursor)
                    : await api.listCodexNativeProjectThreads(selection.endpointId, null, cursor, undefined, selection.kind === 'desktop-project' ? selection.id : undefined)
                for (const thread of page.data) {
                    if (stopped()) break
                    if (typeof thread.id !== 'string' || threads.has(thread.id) || state.visible.has(thread.id) || state.hidden.has(thread.id)) continue
                    threads.add(thread.id)
                    update(selection.endpointId, await api.updateCodexNativeVisibility(selection.endpointId, { action: 'track-thread', threadId: thread.id }))
                }
                if (page.nextCursor && cursors.has(page.nextCursor)) throw new Error('Import paused before completing this selection. Try again to continue.')
                cursor = page.nextCursor ?? undefined
                if (cursor) cursors.add(cursor)
            } while (cursor)
        }
    }
    return !stopped()
}
