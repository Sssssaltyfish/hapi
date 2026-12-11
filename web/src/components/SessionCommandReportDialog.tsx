import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { AgyReportCommand, ClaudeLiveReport, CommandReportEntry } from '@hapi/protocol/slashCommands'
import type { CommandReport } from '@/lib/codexSlashCommands'
import { useSkills } from '@/hooks/queries/useSkills'
import type { ApiClient } from '@/api/client'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useTranslation } from '@/lib/use-translation'

function ReleaseNotes({ text }: { text: string }) {
    const releases = useMemo(() => text.split(/^## /m).slice(1).map(section => {
        const end = section.indexOf('\n')
        return { version: section.slice(0, end).trim(), notes: section.slice(end + 1).trim() }
    }), [text])
    const [selected, setSelected] = useState(0)
    return <>
        {releases.length > 0 && <select aria-label="/changelog" className="w-fit max-w-full rounded bg-[var(--app-secondary-bg)] px-2 py-1"
            value={selected} onChange={event => setSelected(Number(event.target.value))}>
            {releases.map((release, i) => <option key={i} value={i}>{release.version}</option>)}
        </select>}
        <div key={selected} className="overflow-auto whitespace-pre-wrap break-words text-sm">{releases[selected]?.notes ?? text}</div>
    </>
}

function EntryList({ entries }: { entries: CommandReportEntry[] }) {
    return <dl className="min-h-0 space-y-2 overflow-auto text-sm">
        {!entries.length && <div className="text-[var(--app-hint)]">—</div>}
        {entries.map(({ name, description }, index) => <div key={index} className="break-words">
            <dt className="font-medium">{name}</dt>
            {description && <dd className="text-[var(--app-hint)]">{description}</dd>}
        </div>)}
    </dl>
}

function AgyReport({ api, sessionId, command }: { api: ApiClient; sessionId: string; command: AgyReportCommand }) {
    const { t } = useTranslation()
    const query = useQuery({
        queryKey: ['agy-command-report', sessionId, command],
        queryFn: ({ signal }) => api.readAgyCommandReport(sessionId, command, signal),
        retry: false, refetchOnWindowFocus: false,
    })
    if (query.isPending) return <div role="status">{t('loading')}</div>
    if (query.error) return <div role="alert">{query.error.message}
        <button type="button" className="ml-2 text-[var(--app-link)]" onClick={() => void query.refetch()}>{t('button.retry')}</button>
    </div>
    if (command === 'changelog') return <ReleaseNotes text={query.data} />
    return <EntryList entries={query.data.trim().split(/\r?\n/).filter(Boolean).map(line => {
        const [name, ...details] = line.split('\t')
        return { name, description: details.filter(Boolean).join(' · ') }
    })} />
}

function ClaudeSkillReport({ api, sessionId }: { api: ApiClient; sessionId: string }) {
    const { t } = useTranslation()
    const { skills, isLoading, error } = useSkills(api, sessionId)
    if (isLoading) return <div role="status">{t('loading')}</div>
    if (error) return <div role="alert">{error}</div>
    return <EntryList entries={skills} />
}

function ClaudeLiveReportView({ api, sessionId, command }: { api: ApiClient; sessionId: string; command: ClaudeLiveReport }) {
    const { t } = useTranslation()
    const query = useQuery({
        queryKey: ['claude-command-report', sessionId, command],
        queryFn: ({ signal }) => api.readClaudeCommandReport(sessionId, command, signal),
        retry: false, refetchOnWindowFocus: false,
    })
    if (query.isPending) return <div role="status">{t('loading')}</div>
    if (query.error) return <div role="alert">{query.error.message}
        <button type="button" className="ml-2 text-[var(--app-link)]" onClick={() => void query.refetch()}>{t('button.retry')}</button>
    </div>
    return <EntryList entries={query.data} />
}

export function SessionCommandReportDialog({ api, sessionId, report, agents, onClose }: {
    api: ApiClient; sessionId: string; report: CommandReport; agents?: CommandReportEntry[]; onClose: () => void
}) {
    const { t } = useTranslation()
    return <Dialog open onOpenChange={open => { if (!open) onClose() }}>
        <DialogContent aria-describedby={undefined} className="flex max-h-[80dvh] min-w-0 flex-col gap-3 text-sm">
            <DialogHeader><DialogTitle>/{report.command}</DialogTitle></DialogHeader>
            {report.provider === 'agy' && <AgyReport api={api} sessionId={sessionId} command={report.command} />}
            {report.provider === 'claude' && report.command === 'skills' && <ClaudeSkillReport api={api} sessionId={sessionId} />}
            {report.provider === 'claude' && (report.command === 'mcp' || report.command === 'hooks')
                && <ClaudeLiveReportView api={api} sessionId={sessionId} command={report.command} />}
            {report.provider === 'claude' && report.command === 'agents' && (
                agents ? <EntryList entries={agents} /> : <div role="status">{t('sessionConfig.unavailable')}</div>
            )}
        </DialogContent>
    </Dialog>
}
