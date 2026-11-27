import type { ReactNode } from 'react'

export function SettingsFieldLabel(props: { children: ReactNode; hidden?: boolean; description?: string }) {
    if (props.hidden) return null
    if (!props.description) return <div className="mb-2 text-sm font-medium text-[var(--app-fg)]">{props.children}</div>
    return (
        <div className="mb-2">
            <div className="text-sm font-medium text-[var(--app-fg)]">{props.children}</div>
            <div className="mt-0.5 text-xs leading-snug text-[var(--app-hint)]">{props.description}</div>
        </div>
    )
}

export function ChevronRightIcon(props: { className?: string }) {
    return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className={props.className} aria-hidden="true">
            <path d="m9 18 6-6-6-6" />
        </svg>
    )
}

export function CheckIcon(props: { className?: string }) {
    return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" className={props.className} aria-hidden="true">
            <path d="m20 6-11 11-5-5" />
        </svg>
    )
}

export function SettingsDisclosure(props: { label: string; value?: ReactNode; description?: string; open?: boolean; children: ReactNode }) {
    return (
        <details className="group" open={props.open}>
            <summary className="flex min-h-12 cursor-pointer list-none items-center gap-2 px-3 py-2 text-sm hover:bg-[var(--app-subtle-bg)]">
                <span className="min-w-0 flex-1">
                    <span className="block font-medium">{props.label}</span>
                    {props.description && <span className="mt-0.5 block text-xs text-[var(--app-hint)]">{props.description}</span>}
                </span>
                {props.value && <span className="flex items-center gap-2 text-[var(--app-hint)]">{props.value}</span>}
                <ChevronRightIcon className="h-4 w-4 shrink-0 text-[var(--app-hint)] group-open:rotate-90" />
            </summary>
            {props.children}
        </details>
    )
}

export function SettingsPageContent(props: { description?: string; children: ReactNode }) {
    return (
        <div className="mx-auto w-full max-w-[720px] space-y-4 px-1 py-4 sm:space-y-5 sm:px-4 lg:py-6">
            {props.description ? <p className="px-3 text-sm leading-relaxed text-[var(--app-hint)]">{props.description}</p> : null}
            {props.children}
        </div>
    )
}

export function SettingsSection(props: { title?: string; action?: ReactNode; description?: string; children: ReactNode }) {
    return (
        <section>
            {props.title ? (
                <div className="mb-1 flex items-center justify-between gap-3 px-3">
                    <h2 className="text-base font-semibold text-[var(--app-fg)]">{props.title}</h2>
                    {props.action}
                </div>
            ) : null}
            {props.description ? <p className="mb-2 px-3 text-sm text-[var(--app-hint)]">{props.description}</p> : null}
            <div className="divide-y divide-[var(--app-divider)]">
                {props.children}
            </div>
        </section>
    )
}

export function SettingsRow(props: { label: string; description?: string; trailing?: ReactNode; children?: ReactNode; disabled?: boolean }) {
    return (
        <div
            aria-disabled={props.disabled || undefined}
            className={`flex min-h-11 items-center justify-between gap-3 px-3 py-2 ${props.disabled ? 'cursor-not-allowed opacity-50' : ''}`}
        >
            <div className="min-w-0">
                <div className="text-sm font-medium text-[var(--app-fg)]">{props.label}</div>
                {props.description ? <div className="mt-0.5 text-xs leading-snug text-[var(--app-hint)]">{props.description}</div> : null}
                {props.children}
            </div>
            {props.trailing ? <div className="shrink-0 text-sm">{props.trailing}</div> : null}
        </div>
    )
}

export function SettingsSwitch(props: { label: string; description?: string; checked: boolean; onChange: (checked: boolean) => void; disabled?: boolean }) {
    return (
        <SettingsRow label={props.label} description={props.description} disabled={props.disabled} trailing={
            <label className={`relative flex h-6 w-11 items-center ${props.disabled ? 'cursor-not-allowed' : 'cursor-pointer'}`}>
                <input type="checkbox" checked={props.checked} disabled={props.disabled} onChange={(event) => props.onChange(event.target.checked)} className="peer sr-only" aria-label={props.label} />
                <span className={`absolute inset-0 rounded-full transition-colors peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-[var(--app-link)] ${props.disabled ? 'bg-[var(--app-border)]' : 'bg-[var(--app-border)] peer-checked:bg-[var(--app-link)]'}`} />
                <span className="absolute left-0.5 h-5 w-5 rounded-full bg-[var(--app-bg)] shadow-sm transition-transform peer-checked:translate-x-5" />
            </label>
        } />
    )
}

export function SettingsChoiceGroup<T extends string | number>(props: {
    label: string
    description?: string
    hideLabel?: boolean
    value: T
    options: ReadonlyArray<{ value: T; label: string; description?: string }>
    onChange: (value: T) => void
    columns?: 2 | 3 | 4 | 5 | 6
    children?: ReactNode
}) {
    const columns = props.columns === 6
        ? 'grid-cols-6'
        : props.columns === 5
            ? 'grid-cols-5'
            : props.columns === 4
                ? 'grid-cols-2 sm:grid-cols-4'
                : props.columns === 3
                    ? 'grid-cols-3'
                    : 'grid-cols-2'
    return (
        <div className="px-3 py-3">
            <SettingsFieldLabel hidden={props.hideLabel} description={props.description}>{props.label}</SettingsFieldLabel>
            <div role="radiogroup" aria-label={props.label} className={`grid ${columns} gap-0.5 rounded-lg bg-[var(--app-subtle-bg)] p-1`}>
                {props.options.map((option) => {
                    const selected = props.value === option.value
                    return (
                        <button
                            key={String(option.value)}
                            type="button"
                            role="radio"
                            aria-checked={selected}
                            onClick={() => props.onChange(option.value)}
                            className={`min-w-0 rounded-md ${props.columns === 6 ? 'px-0 text-xs sm:text-sm' : 'px-2 text-sm'} py-2 text-center transition-colors focus-visible:outline-[var(--app-link)] ${selected
                                ? 'bg-[var(--app-bg)] text-[var(--app-link)] shadow-sm'
                                : 'text-[var(--app-fg)] hover:bg-[var(--app-bg)]/60'}`}
                        >
                            <span className="block whitespace-normal break-words font-medium leading-snug">{option.label}</span>
                            {option.description ? <span className="mt-0.5 block whitespace-normal break-words text-xs leading-snug text-[var(--app-hint)]">{option.description}</span> : null}
                        </button>
                    )
                })}
            </div>
            {props.children}
        </div>
    )
}

export function SettingsLinkRow(props: { label: string; value?: string; description?: string; onClick: () => void }) {
    return (
        <button type="button" onClick={props.onClick} className="flex min-h-12 w-full items-center gap-3 px-3 py-3 text-left transition-colors hover:bg-[var(--app-subtle-bg)]">
            <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium text-[var(--app-fg)]">{props.label}</span>
                {props.description ? <span className="mt-0.5 block text-xs text-[var(--app-hint)]">{props.description}</span> : null}
            </span>
            {props.value ? <span className="max-w-[45%] truncate text-sm text-[var(--app-hint)]">{props.value}</span> : null}
            <ChevronRightIcon className="h-4 w-4 shrink-0 text-[var(--app-hint)]" />
        </button>
    )
}
