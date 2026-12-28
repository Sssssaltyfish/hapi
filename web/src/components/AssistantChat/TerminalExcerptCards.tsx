import { memo, useState } from 'react'
import type { TerminalBlock } from '@/lib/terminal-composer'
import { useTranslation } from '@/lib/use-translation'

const TerminalPreview = memo(function TerminalPreview({ kind, text }: Pick<TerminalBlock, 'kind' | 'text'>) {
    const { t } = useTranslation()
    const [open, setOpen] = useState(false)
    let count = text.endsWith('\n') ? 0 : 1
    for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) count++
    return <>
        <button type="button" aria-expanded={open} onClick={() => setOpen(value => !value)}
            className="flex w-full min-w-0 items-center gap-2 rounded-lg px-3 py-2 text-left hover:bg-[var(--app-subtle-bg)]">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
                strokeLinecap="round" strokeLinejoin="round" className="shrink-0 text-[var(--app-link)]" aria-hidden="true">
                <rect x="2" y="4" width="20" height="16" rx="3" /><path d="m6 9 3 3-3 3m6 0h5" />
            </svg>
            <span className="min-w-0 flex-1">
                <span className="flex items-baseline gap-2">
                    <span className="truncate font-medium">{t(kind === 'selection' ? 'terminal.card.selection' : 'terminal.card.output')}</span>
                    <span className="shrink-0 text-[var(--app-hint)]">{t('terminal.card.lines', { count })}</span>
                </span>
                {!open && <span className="block truncate font-mono text-[var(--app-hint)]">{text.trimStart().split('\n', 1)[0]}</span>}
            </span>
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6"
                className={`shrink-0 text-[var(--app-hint)] ${open ? 'rotate-90' : ''}`} aria-hidden="true"><path d="m6 3 5 5-5 5" /></svg>
        </button>
        {open && <pre data-hapi-nested-scroll="true"
            className="m-0 max-h-[min(10rem,24dvh)] overflow-auto whitespace-pre-wrap break-words border-t border-[var(--app-divider)] px-3 py-2 font-mono select-text [overflow-wrap:anywhere]">{text}</pre>}
    </>
})

export function TerminalExcerptCards({ terminals, onRemove }: {
    terminals: readonly TerminalBlock[]
    onRemove?: (index: number) => void
}) {
    const { t } = useTranslation()
    return terminals.map(({ kind, text }, index) => (
        <div key={kind + ':' + index + ':' + text.length} className="relative min-w-0 rounded-xl border border-[var(--app-border)] bg-[var(--app-subtle-bg)] text-xs leading-4 text-[var(--app-fg)]">
            <div className={onRemove ? '[&>button]:pr-10' : undefined}>
                <TerminalPreview kind={kind} text={text} />
            </div>
            {onRemove && <button type="button" aria-label={t('terminal.card.remove')}
                className="absolute right-0 top-1 grid h-10 w-10 place-items-center rounded-full text-base text-[var(--app-hint)] hover:text-[var(--app-fg)]"
                onClick={() => onRemove(index)}>×</button>}
        </div>
    ))
}
