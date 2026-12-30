import { useMemo } from 'react'
import type { CliOutput } from '@/chat/reducerCliOutput'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { CodeBlock } from '@/components/CodeBlock'
import { useTranslation } from '@/lib/use-translation'

const LABELS: Record<string, string> = {
    'command-name': 'terminal.commandName',
    'command-message': 'terminal.commandMessage',
    'command-args': 'terminal.commandArgs',
    'local-command-stdout': 'terminal.stdout',
    'local-command-stderr': 'terminal.stderr',
}
const PREVIEW_LINE_THRESHOLD = 14
const PREVIEW_CHAR_THRESHOLD = 1600
const PREVIEW_MAX_HEIGHT = 220

function buildCliOutput(output: CliOutput, t: (key: string) => string): string {
    return output.sections.map(({ tag, text }) => {
        if (!tag) return text
        const label = LABELS[tag] ? t(LABELS[tag]) : tag.replace(/-/g, ' ')
        return text ? `${label}:\n${text}` : `${label}:`
    }).join('\n\n')
}

function shouldCollapsePreview(text: string): boolean {
    if (text.length > PREVIEW_CHAR_THRESHOLD) return true
    return text.split('\n').length > PREVIEW_LINE_THRESHOLD
}

function DetailsIcon() {
    return (
        <svg className="h-4 w-4" viewBox="0 0 16 16" fill="none">
            <path d="M6 3l5 5-5 5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
    )
}

function CliIcon() {
    return (
        <svg className="h-4 w-4" viewBox="0 0 16 16" fill="none">
            <path d="M3 4.5l3 3-3 3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            <path d="M8.5 10.5h4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
    )
}

export function CliOutputBlock({ output }: { output: CliOutput }) {
    const { t } = useTranslation()
    const content = useMemo(() => buildCliOutput(output, t), [output, t])
    const isCollapsedPreview = useMemo(() => shouldCollapsePreview(content), [content])
    const title = output.commandName ?? t('terminal.commandName')

    return (
        <div className="overflow-hidden rounded-[20px] bg-[var(--app-tool-card-bg)] p-3 shadow-none">
            <Dialog>
                <DialogTrigger asChild>
                    <button type="button" className="w-full text-left">
                        <div className="flex flex-col gap-2">
                            <div className="flex items-center justify-between gap-3">
                                <div className="min-w-0 flex items-center gap-2">
                                    <div className="flex h-4 w-4 shrink-0 items-center justify-center text-[var(--app-tool-card-accent)] leading-none">
                                        <CliIcon />
                                    </div>
                                    <div className="min-w-0 truncate text-sm font-medium leading-tight text-[var(--app-fg)]">
                                        {title}
                                    </div>
                                </div>
                                <span className="text-[var(--app-hint)]">
                                    <DetailsIcon />
                                </span>
                            </div>
                            <CodeBlock
                                code={content}
                                language="shellscript"
                                title="Terminal output"
                                showCopyButton={false}
                                showWrapToggle={false}
                                collapseLongContent={isCollapsedPreview}
                                collapsedHeight={PREVIEW_MAX_HEIGHT}
                            />
                        </div>
                    </button>
                </DialogTrigger>
                <DialogContent className="max-w-3xl">
                    <DialogHeader>
                        <DialogTitle>{title}</DialogTitle>
                    </DialogHeader>
                    <div className="mt-3 max-h-[75vh] overflow-auto">
                        <CodeBlock code={content} language="shellscript" title="Terminal output" />
                    </div>
                </DialogContent>
            </Dialog>
        </div>
    )
}
