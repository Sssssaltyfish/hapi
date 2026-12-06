import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { AgyReportCommand } from '@hapi/protocol/slashCommands'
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

export function AgyCommandReportDialog({ api, sessionId, command, onClose }: {
    api: ApiClient; sessionId: string; command: AgyReportCommand; onClose: () => void
}) {
    const { t } = useTranslation()
    const query = useQuery({
        queryKey: ['agy-command-report', sessionId, command],
        queryFn: ({ signal }) => api.readAgyCommandReport(sessionId, command, signal),
        retry: false, refetchOnWindowFocus: false,
    })
    return <Dialog open onOpenChange={open => { if (!open) onClose() }}>
        <DialogContent aria-describedby={undefined} className="flex max-h-[80dvh] min-w-0 flex-col gap-3">
            <DialogHeader><DialogTitle>/{command}</DialogTitle></DialogHeader>
            {query.isError && <div role="alert" className="text-sm">{query.error.message}
                <button type="button" className="ml-2 text-[var(--app-link)]" onClick={() => void query.refetch()}>{t('button.retry')}</button>
            </div>}
            {query.isPending && <div role="status" className="text-sm text-[var(--app-hint)]">{t('loading')}</div>}
            {query.data !== undefined && (command === 'changelog' ? <ReleaseNotes text={query.data} /> :
                <dl className="min-h-0 space-y-2 overflow-auto text-sm">
                    {query.data.trim().split(/\r?\n/).map((line, i) => {
                        const [name, ...details] = line.split('\t')
                        return <div key={i} className="break-words"><dt className="font-medium">{name}</dt>
                            {details.length > 0 && <dd className="text-[var(--app-hint)]">{details.filter(Boolean).join(' · ')}</dd>}
                        </div>
                    })}
                </dl>)}
        </DialogContent>
    </Dialog>
}
