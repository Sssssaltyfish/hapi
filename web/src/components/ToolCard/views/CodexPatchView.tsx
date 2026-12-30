import { CodeBlock } from '@/components/CodeBlock'
import { DiffInlineView, DiffView } from '@/components/DiffView'
import { codexPatchFiles, patchEntries } from '../codexPatch'
import { cn } from '@/lib/utils'
import type { ToolViewProps } from './_all'
import { resolveDisplayPath } from '@/utils/path'

const MAX_INLINE_FILES = 3

export function CodexPatchView({ block, metadata, surface, className }: ToolViewProps) {
    const dialog = surface === 'dialog'
    if (!dialog && patchEntries(block.tool.input).length > MAX_INLINE_FILES) return null
    const files = codexPatchFiles(block.tool.input)
    // Preview only complete, short diffs. File summaries belong in the details.
    if (!dialog) {
        if (!files.length || files.length > MAX_INLINE_FILES) return null
        let lines = 0
        for (const { diff } of files) {
            if (!diff?.sections.length) return null
            for (const section of diff.sections) {
                lines += section.lines.length
                if (lines >= 50) return null
                let chars = 0
                for (const line of section.lines) {
                    chars += line.length
                    if (chars >= 2000) return null
                }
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
