import { useMemo } from 'react'
import { CodeBlock } from '@/components/CodeBlock'
import { DiffInlineView, DiffView } from '@/components/DiffView'
import { codexPatchFiles, patchStats } from '../codexPatch'
import type { ToolViewProps } from './_all'
import { resolveDisplayPath } from '@/utils/path'

export function CodexPatchView({ block, metadata, surface, compact, onOpenDetails }: ToolViewProps) {
    const files = useMemo(() => codexPatchFiles(block.tool.input), [block.tool.input])
    const dialog = surface === 'dialog'
    const short = !compact && files.length <= 3 && files.reduce((total, { diff }) =>
        total + (diff?.sections.reduce((n, part) => n + part.lines.length, 0) ?? 0), 0) < 50
    return (
        <div className="flex min-w-0 flex-col gap-1">
            {(dialog ? files : files.slice(0, 5)).map((file, index) => {
                const source = resolveDisplayPath(file.path, metadata)
                const path = file.moveTo ? source + ' → ' + resolveDisplayPath(file.moveTo, metadata) : source
                if (file.diff && dialog) {
                    return <DiffInlineView key={index} diff={file.diff} filePath={path || undefined}
                        showHeader collapsible={files.length > 1} size="comfortable" scrollY />
                }
                if (file.diff && short && file.diff.sections.every(part => part.lines.join('').length < 2000)) {
                    return <DiffView key={index} diff={file.diff} filePath={path || undefined} />
                }
                if (dialog && file.raw) {
                    return <CodeBlock key={index} code={file.raw} title={path} language="diff" scrollY />
                }
                const marker = file.moveTo ? 'R' : file.kind === 'add' ? 'A' : file.kind === 'delete' ? 'D' : 'M'
                const label = <><span className="text-[var(--app-hint)]">{marker}</span>
                    <span className="min-w-0 flex-1 break-all">{path || 'Diff'}</span>
                    <span className="shrink-0 text-[var(--app-hint)]">{patchStats([file])}</span></>
                const row = 'flex min-w-0 items-baseline gap-2 py-0.5 text-left font-mono text-xs'
                return dialog ? <div key={index} className={row}>{label}</div>
                    : <button key={index} type="button" className={row} onClick={event => onOpenDetails?.(event.currentTarget)}>{label}</button>
            })}
            {!dialog && files.length > 5 && <button type="button" className="text-left text-xs text-[var(--app-hint)]"
                onClick={event => onOpenDetails?.(event.currentTarget)}>+{files.length - 5}</button>}
        </div>
    )
}
