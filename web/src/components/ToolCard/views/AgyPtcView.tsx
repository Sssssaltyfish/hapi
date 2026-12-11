import { isObject, safeStringify } from '@hapi/protocol'
import { CodeBlock } from '@/components/CodeBlock'
import type { ToolViewProps } from './_all'

/** Presentation only: code is never evaluated, and subcalls come from the chat trace. */
export function AgyPtcView({ block, surface }: ToolViewProps) {
    const input = block.tool.input
    const dialog = surface === 'dialog'
    const codeProps = {
        collapseLongContent: !dialog,
        showCopyButton: dialog,
        showWrapToggle: dialog,
        ...(dialog ? { size: 'comfortable' as const, scrollY: true } : {}),
    }
    if (!isObject(input) || typeof input.code !== 'string') {
        return <CodeBlock code={safeStringify(input)} language="json" {...codeProps} />
    }
    return <div className="flex min-w-0 flex-col gap-3">
        <CodeBlock code={input.code} language="typescript" title="TypeScript" {...codeProps} />
        {dialog && isObject(input.payloads) ? Object.entries(input.payloads).map(([name, value]) => (
            <CodeBlock key={name} code={typeof value === 'string' ? value : safeStringify(value)}
                language={typeof value === 'string' ? 'text' : 'json'} title={`P.${name}`} {...codeProps} />
        )) : null}
        {dialog ? <div className="flex flex-wrap gap-x-3 gap-y-1 font-mono text-xs text-[var(--app-hint)]">
            {typeof input.cwd === 'string' ? <span className="break-all">cwd: {input.cwd}</span> : null}
            {typeof input.timeoutMs === 'number' ? <span>timeoutMs: {input.timeoutMs}</span> : null}
            {typeof input.maxOutputBytes === 'number' ? <span>maxOutputBytes: {input.maxOutputBytes}</span> : null}
        </div> : null}
    </div>
}
