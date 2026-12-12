import { useMemo } from 'react'
import { CodeBlock } from '@/components/CodeBlock'
import { DiffInlineView, DiffView } from '@/components/DiffView'
import { codexPatchFiles } from '../codexPatch'
import { cn } from '@/lib/utils'
import type { ToolViewProps } from './_all'
import { resolveDisplayPath } from '@/utils/path'

export function CodexPatchView({ block, metadata, surface, className }: ToolViewProps) {
    const files = useMemo(() => codexPatchFiles(block.tool.input), [block.tool.input])
    const dialog = surface === 'dialog'
    // Preview only complete, short diffs. File summaries belong in the details.
    if (!dialog) {
        if (!files.length || files.length > 3) return null
        let lines = 0
        for (const { diff } of files) {
            if (!diff?.sections.length) return null
            for (const section of diff.sections) {
                lines += section.lines.length
                if (lines >= 50 || section.lines.join('').length >= 2000) return null
            }
        }
    }
    return (
        <div className={cn('flex min-w-0 flex-col gap-1', className)}>
            {files.map((file, index) => {
                const source = resolveDisplayPath(file.path, metadata)
                const path = file.moveTo ? source + ' → ' + resolveDisplayPath(file.moveTo, metadata) : source
                if (file.diff && dialog) {
                    return <DiffInlineView key={index} diff={file.diff} filePath={path || undefined}
                        showHeader collapsible={files.length > 1} size="comfortable" scrollY />
                }
                if (file.diff) {
                    return <DiffView key={index} diff={file.diff} filePath={path || undefined} />
                }
                if (file.raw) {
                    return <CodeBlock key={index} code={file.raw} title={path} language="diff" scrollY />
                }
                const marker = file.moveTo ? 'R' : file.kind === 'add' ? 'A' : file.kind === 'delete' ? 'D' : 'M'
                return (
                    <div key={index} className="flex min-w-0 items-baseline gap-2 py-0.5 font-mono text-xs">
                        <span className="text-[var(--app-hint)]">{marker}</span>
                        <span className="min-w-0 flex-1 break-all">{path || 'Diff'}</span>
                    </div>
                )
            })}
        </div>
    )
}
