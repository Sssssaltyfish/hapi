import { GlobeIcon } from '@/components/ToolCard/icons'

// Desktop emits this as an entire assistant message part.
export function getBrowserCompletionTitle(text: string): string | undefined {
    const match = /^::browser-complete\{title="((?:[^"\\\r\n]|\\["\\])+)"\}[ \t]*(?:\r?\n)?$/.exec(text)
    return match?.[1].replace(/\\(["\\])/g, '$1').trim() || undefined
}

export function BrowserCompletion({ title }: { title: string }) {
    return (
        <div className="flex min-w-0 items-baseline gap-1.5 text-sm leading-5 text-[var(--app-hint)]">
            <span aria-hidden="true" className="self-start pt-0.5"><GlobeIcon className="size-4" /></span>
            <span className="min-w-0 break-words">{title}</span>
        </div>
    )
}
