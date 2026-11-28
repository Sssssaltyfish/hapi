import { useEffect, useRef, useState, type InputHTMLAttributes } from 'react'
import { useInfiniteQuery, useIsFetching, useQuery, useQueryClient } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'
import type { NativeVisibilityState } from '@hapi/protocol/codexNativeVisibility'
import type { NativeImportProject, NativeEndpoint } from './types'
import { nativeCatalogKey, refreshNativeCatalog } from './catalogQueries'
import { importNativeSelection, isNativeBackgroundThread, nativeImportSelectionKey, nativeImportTitle, type NativeImportSelection } from './nativeImport'
import { useTranslation } from '@/lib/use-translation'
import { Button } from '@/components/ui/button'
import { NativeProjectActions } from './NativeCatalogActions'
import { CheckIcon, RefreshIcon } from '@/components/icons'
import { DisclosureChevron } from '@/components/ui/disclosure'
import { formatRelativeTime } from '@/lib/relativeTime'

type TreeSelection = {
    selected: ReadonlyMap<string, NativeImportSelection>
    toggle: (selection: NativeImportSelection) => void
    busy: boolean
}
const rowClass = 'flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-[var(--app-subtle-bg)] focus-visible:outline-[var(--app-link)]'

function SelectMark(props: InputHTMLAttributes<HTMLInputElement> & { 'data-testid'?: string }) {
    return <span className="relative inline-flex size-5 shrink-0">
        <input {...props} type="checkbox" className="peer sr-only" />
        <span aria-hidden="true" className="grid size-full place-content-center rounded-full border border-[var(--app-hint)] text-transparent peer-checked:border-[var(--app-link)] peer-checked:bg-[var(--app-link)] peer-checked:text-[var(--app-bg)] peer-focus-visible:ring-2 peer-focus-visible:ring-[var(--app-link)] peer-focus-visible:ring-offset-2">
            <CheckIcon className="size-3.5" />
        </span>
    </span>
}

type MemberProps = { api: ApiClient; endpointId: string; projectId: string | null; desktopProjectId?: string; visibility: NativeVisibilityState; selection: TreeSelection; background?: boolean }

function CandidateThreads({ api, endpointId, projectId, desktopProjectId, visibility, selection, background, whole = false, recent = false }: MemberProps & { whole?: boolean; recent?: boolean }) {
    const { t } = useTranslation()
    const added = new Set(visibility.threadIds)
    const query = useInfiniteQuery({
        queryKey: nativeCatalogKey(api, endpointId, 'members', recent ? 'recent' : background ? 'background' : desktopProjectId ? `desktop:${desktopProjectId}` : projectId ?? 'projectless'),
        queryFn: async ({ pageParam, signal }) => {
            let cursor = pageParam
            const seen = new Set<string>()
            for (;;) {
                if (cursor) seen.add(cursor)
                const page = recent ? await api.listCodexNativeImportThreads(endpointId, cursor, signal)
                    : background ? await api.listCodexNativeBackgroundThreads(endpointId, cursor, signal)
                    : await api.listCodexNativeProjectThreads(endpointId, projectId, cursor, signal, desktopProjectId)
                if (page.nextCursor && seen.has(page.nextCursor)) throw new Error('This page did not advance. Retry to continue.')
                const data = page.data.filter(thread => typeof thread.id === 'string' && !added.has(thread.id) && (background || !isNativeBackgroundThread(thread)))
                // Skip empty pages, but keep large/sparse directories user-paged.
                if (data.length || !page.nextCursor || seen.size >= 2) return { ...page, data }
                cursor = page.nextCursor
            }
        },
        initialPageParam: undefined as string | undefined,
        getNextPageParam: page => page.nextCursor ?? undefined,
        gcTime: 0,
        staleTime: 0,
        refetchOnWindowFocus: true,
        retry: false,
    })
    const rows = [...new Map((query.data?.pages.flatMap(page => page.data) ?? []).filter(thread => typeof thread.id === 'string').map(thread => [thread.id as string, thread])).values()]
    const visible = rows.filter(thread => !added.has(String(thread.id)))
    return <div className="min-w-0">
        {query.isPending && <p className="px-2 py-2 text-xs text-[var(--app-hint)]">{t('loading')}</p>}
        {visible.map(thread => {
            const id = String(thread.id), title = nativeImportTitle(thread)
            const item: NativeImportSelection = { endpointId, kind: 'thread', id, name: title }
            const explicit = selection.selected.has(nativeImportSelectionKey(item))
            const inherited = whole && !visibility.hiddenThreadIds.includes(id)
            return <label key={id} className={`${rowClass} cursor-pointer gap-3`}>
                <span className="min-w-0 flex-1 break-words py-1.5">{title}</span>
                {typeof thread.updatedAt === 'number' && <span className="shrink-0 text-xs tabular-nums text-[var(--app-hint)]">{formatRelativeTime(thread.updatedAt, t)}</span>}
                <SelectMark data-testid={`native-import-thread-${id}`} aria-label={t('native.import.selectThread', { name: title })}
                    checked={explicit || inherited} disabled={selection.busy || inherited} onChange={() => selection.toggle(item)} />
            </label>
        })}
        {!query.isPending && !visible.length && !query.hasNextPage && !query.error && <p className="px-2 py-2 text-xs text-[var(--app-hint)]">{t('native.import.empty')}</p>}
        {query.hasNextPage && <button type="button" className="min-h-10 px-2 text-sm text-[var(--app-link)]" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>{t(query.isFetchingNextPage ? 'loading' : 'native.import.more')}</button>}
        {query.error && <p role="alert" className="px-2 py-2 text-xs text-red-600">{query.error.message} <button type="button" className="underline" onClick={() => void (query.hasNextPage ? query.fetchNextPage() : query.refetch())}>{t('button.retry')}</button></p>}
    </div>
}

function ImportMembers(props: MemberProps & { name: string }) {
    const { api, endpointId, projectId, desktopProjectId, name, visibility, selection, background } = props
    const { t } = useTranslation()
    const [open, setOpen] = useState(false)
    const parent: NativeImportSelection = { endpointId, kind: background ? 'background' : desktopProjectId ? 'desktop-project' : projectId === null ? 'projectless' : 'project', id: desktopProjectId ?? projectId ?? '', name }
    const whole = selection.selected.has(nativeImportSelectionKey(parent))
    return <div className="min-w-0">
        <div className="flex items-center">
            <button type="button" className={rowClass} aria-expanded={open} data-testid={background ? `native-import-background-${endpointId}` : desktopProjectId ? `native-import-desktop-project-${endpointId}-${desktopProjectId}` : projectId === null ? `native-import-projectless-${endpointId}` : `native-import-project-${endpointId}-${projectId}`} onClick={() => setOpen(!open)}>
                <DisclosureChevron open={open} className="text-[var(--app-hint)]" /><span className="break-words">{name}</span>
            </button>
            {desktopProjectId || (projectId && visibility?.projects.some(project => project.id === projectId)) ? <NativeProjectActions api={api} endpointId={endpointId} projectId={desktopProjectId ?? projectId!} name={name} desktopOnly={Boolean(desktopProjectId)} /> : null}
            <label className="flex min-h-11 min-w-11 cursor-pointer items-center justify-end pr-2">
                <SelectMark checked={whole} disabled={selection.busy} aria-label={t('native.import.selectProject', { name })} onChange={() => selection.toggle(parent)} />
            </label>
        </div>
        {open && <div className="pl-6"><CandidateThreads {...props} whole={whole} /></div>}
    </div>
}

function ImportEndpoint({ api, endpoint, selection, initiallyOpen }: { api: ApiClient; endpoint: NativeEndpoint; selection: TreeSelection; initiallyOpen: boolean }) {
    const { t } = useTranslation()
    const client = useQueryClient()
    const key = nativeCatalogKey(api, endpoint.id)
    const fetching = useIsFetching({ queryKey: key }) > 0
    const [open, setOpen] = useState(initiallyOpen)
    const [view, setView] = useState<'recent' | 'workspaces'>('recent')
    const projects = useInfiniteQuery({
        queryKey: nativeCatalogKey(api, endpoint.id, 'import-projects'),
        queryFn: async ({ pageParam, signal }) => {
            const page = await api.listCodexNativeImportProjects(endpoint.id, pageParam, signal)
            if (pageParam && page.nextCursor === pageParam) throw new Error('This page did not advance. Retry to continue.')
            return page
        },
        initialPageParam: undefined as string | undefined,
        getNextPageParam: page => page.nextCursor ?? undefined,
        enabled: open && view === 'workspaces',
        retry: false,
    })
    const visibility = useQuery({ queryKey: nativeCatalogKey(api, endpoint.id, 'visibility'), queryFn: ({ signal }) => api.getCodexNativeVisibility(endpoint.id, signal), enabled: open, staleTime: 0, retry: false })
    const rows = [...new Map<string, NativeImportProject>([
        ...(visibility.data?.projects ?? []).map(project => [`daemon:${project.id}`, { id: project.id, name: project.name ?? project.id, roots: [] as NativeImportProject['roots'] }] as const),
        ...(projects.data?.pages.flatMap(page => page.data) ?? []).map(project => [`${project.desktopProjectId ? 'desktop' : 'daemon'}:${project.id}`, project] as const),
    ]).values()]
    return <div className="min-w-0">
        <button type="button" className={`${rowClass} w-full font-medium`} aria-expanded={open} data-testid={`native-import-endpoint-${endpoint.id}`} onClick={() => setOpen(!open)}>
            <DisclosureChevron open={open} className="text-[var(--app-hint)]" />{endpoint.label}
        </button>
        {open ? <div className="pl-2">
            <div className="flex gap-1 px-1">
                {(['recent', 'workspaces'] as const).map(mode => <button key={mode} type="button" aria-pressed={view === mode} onClick={() => setView(mode)}
                    className={`min-h-9 rounded-md px-3 text-sm ${view === mode ? 'bg-[var(--app-subtle-bg)] font-medium text-[var(--app-fg)]' : 'text-[var(--app-hint)]'}`}>{t(mode === 'recent' ? 'native.import.recent' : 'native.import.workspaces')}</button>)}
                <button type="button" className="ml-auto grid size-9 place-items-center rounded-md text-[var(--app-hint)] hover:bg-[var(--app-subtle-bg)]" aria-label={t('common.refresh')} disabled={fetching} onClick={() => void client.invalidateQueries({ queryKey: key })}>
                    <RefreshIcon className={`size-4 ${fetching ? 'motion-safe:animate-spin' : ''}`} />
                </button>
            </div>
            {visibility.isPending && <p className="px-2 py-2 text-xs text-[var(--app-hint)]">{t('loading')}</p>}
            {visibility.error && <p role="alert">{visibility.error.message} <button type="button" className="underline" onClick={() => void visibility.refetch()}>{t('button.retry')}</button></p>}
            {visibility.data && (view === 'recent' ? <CandidateThreads api={api} endpointId={endpoint.id} projectId={null} visibility={visibility.data} selection={selection} recent /> : <>
            {rows.map(project => <ImportMembers key={`${project.desktopProjectId ? 'desktop' : 'daemon'}:${project.id}`} api={api} endpointId={endpoint.id} projectId={project.desktopProjectId ? null : project.id} desktopProjectId={project.desktopProjectId} name={project.name} visibility={visibility.data} selection={selection} />)}
            <ImportMembers api={api} endpointId={endpoint.id} projectId={null} name={t('newSession.native.noWorkspace')} visibility={visibility.data} selection={selection} />
            {projects.isPending ? <p className="py-2 text-xs text-[var(--app-hint)]">{t('loading')}</p> : null}
            {projects.hasNextPage ? <button type="button" className="py-2 text-xs text-[var(--app-link)]" disabled={projects.isFetchingNextPage} onClick={() => void projects.fetchNextPage()}>{t('newSession.native.moreWorkspaces')}</button> : null}
            {projects.error ? <p role="alert" className="py-2 text-xs text-red-600">{projects.error.message} <button type="button" className="underline" onClick={() => void projects.refetch()}>{t('button.retry')}</button></p> : null}
            <ImportMembers api={api} endpointId={endpoint.id} projectId={null} name={t('native.import.background')} visibility={visibility.data} selection={selection} background />
            </>)}
        </div> : null}
    </div>
}

export function NativeImportTree({ api, endpoints, initialEndpointId }: { api: ApiClient; endpoints: NativeEndpoint[]; initialEndpointId?: string }) {
    const { t } = useTranslation()
    const client = useQueryClient()
    const [open, setOpen] = useState(false)
    const [selected, setSelected] = useState<Map<string, NativeImportSelection>>(new Map())
    const [busy, setBusy] = useState(false)
    const [progress, setProgress] = useState(0)
    const [message, setMessage] = useState('')
    const [error, setError] = useState('')
    const stopped = useRef(false), alive = useRef(true)
    useEffect(() => { alive.current = true; return () => { alive.current = false; stopped.current = true } }, [])
    const toggle = (selection: NativeImportSelection) => setSelected(current => {
        const next = new Map(current), key = nativeImportSelectionKey(selection)
        if (next.has(key)) next.delete(key); else next.set(key, selection)
        return next
    })
    const run = async () => {
        stopped.current = false; setBusy(true); setError(''); setMessage(''); setProgress(0)
        try {
            const complete = await importNativeSelection(api, [...selected.values()], () => stopped.current, count => { if (alive.current) setProgress(count) })
            if (alive.current) { setMessage(t(complete ? 'native.import.complete' : 'native.import.cancelled')); if (complete) setSelected(new Map()) }
        } catch (error) { if (alive.current) setError(error instanceof Error ? error.message : String(error)) }
        finally { await refreshNativeCatalog(client, api, [...new Set([...selected.values()].map(item => item.endpointId))]); if (alive.current) setBusy(false) }
    }
    return <section className="px-3 py-3">
        <button type="button" data-testid="native-import-toggle" aria-expanded={open} className="text-sm text-[var(--app-link)]" onClick={() => { if (open) stopped.current = true; setOpen(!open) }}>{t('native.import.title')}</button>
        {open ? <div data-testid="native-import-tree" className="mt-2 space-y-2">
            <div className="max-h-[min(50dvh,28rem)] overflow-y-auto">
                {endpoints.map(endpoint => <ImportEndpoint key={endpoint.id} api={api} endpoint={endpoint} selection={{ selected, toggle, busy }} initiallyOpen={endpoints.length === 1 || endpoint.id === initialEndpointId} />)}
            </div>
            {!endpoints.length ? <p className="text-xs text-[var(--app-hint)]">{t('native.import.noEndpoints')}</p> : null}
            <div className="flex items-center gap-3">
                <Button type="button" disabled={busy || selected.size === 0} onClick={() => void run()}>{t('native.import.selected', { count: selected.size })}</Button>
                {busy ? <button type="button" className="text-sm text-[var(--app-link)]" onClick={() => { stopped.current = true }}>{t('button.cancel')}</button> : null}
            </div>
            {busy ? <p role="status" className="text-xs text-[var(--app-hint)]">{t('native.import.progress', { count: progress })}</p> : null}
            {message ? <p role="status" className="text-xs text-[var(--app-hint)]">{message}</p> : null}
            {error ? <p role="alert" className="text-xs text-red-600">{error}</p> : null}
        </div> : null}
    </section>
}
