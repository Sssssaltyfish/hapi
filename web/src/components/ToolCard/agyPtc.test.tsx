import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { ToolCallBlock } from '@/chat/types'
import { buildVisibleChatBlocks, isTerminalToolBlock } from '@/chat/toolGroups'
import { I18nProvider } from '@/lib/i18n-context'
import { getToolPresentation } from './knownTools'
import { getToolFullViewComponent, getToolViewComponent } from './views/_all'
import { getToolResultViewComponent } from './views/_results'
import { TraceSection } from './trace'

vi.mock('@/components/CodeBlock', () => ({ CodeBlock: ({ code }: { code: string }) => <pre>{code}</pre> }))
afterEach(cleanup)

function block(name = 'Run mcp_agy-ptc_vm_exec'): ToolCallBlock {
    return { kind: 'tool-call', id: 'ptc-call', localId: null, createdAt: 100, children: [], tool: {
        id: 'ptc-call', name, state: 'completed', nativeKind: 'other', input: {
            title: 'Inspect project symbols', cwd: '/workspace/project', toolSummary: 'Inspect symbols with PTC',
            code: 'return await search.glob("src/*.ts");', payloads: { source: 'line one\nline two' }, timeoutMs: 20000,
        }, result: { output: '[ptc run ok | 1 ops | 5ms]\nResult:\n{"files":2}', is_error: false },
        createdAt: 100, startedAt: 100, completedAt: 105, execStartedAt: null, execCompletedAt: null, description: null,
    } }
}

it('routes live ACP and MCP names through code input, real output envelopes and ordinary tool grouping', () => {
    for (const name of ['Run mcp_agy-ptc_vm_exec', 'mcp_agy-ptc_vm_exec', 'mcp__agy-ptc_vm__exec']) {
        const value = block(name)
        expect(getToolPresentation({ toolName: name, input: value.tool.input, result: value.tool.result, childrenCount: 0, description: null, metadata: null }))
            .toMatchObject({ title: 'Inspect project symbols', subtitle: '/workspace/project', minimal: false })
        expect(getToolViewComponent(name)).toBe(getToolFullViewComponent(name))
        const Full = getToolFullViewComponent(name)!
        const Result = getToolResultViewComponent(name)
        render(<><Full block={value} metadata={null} surface="dialog" /><Result block={value} metadata={null} surface="dialog" /></>)
        expect(screen.getByText('return await search.glob("src/*.ts");')).toBeTruthy()
        expect(screen.getByText('line one line two')).toBeTruthy()
        expect(screen.getByText(/\[ptc run ok/).textContent).toBe('[ptc run ok | 1 ops | 5ms]\nResult:\n{"files":2}')
        cleanup()
        value.tool.result = { content: [{ type: 'text', text: '# raw program output' }], structuredContent: { files: 2 } }
        render(<Result block={value} metadata={null} surface="inline" />)
        expect(screen.getByText('# raw program output').tagName).toBe('PRE')
        expect(screen.getByText(/"files": 2/)).toBeTruthy()
        cleanup()
        value.tool.nativeKind = 'shell'
        expect(isTerminalToolBlock(value)).toBe(false)
        expect(buildVisibleChatBlocks([value, { ...value, id: 'next' }], { hasMoreMessages: false, groupingMode: 'grouped' })[0])
            .toMatchObject({ kind: 'tool-group', summary: { countsByKind: { other: 2, command: 0 }, otherTargets: ['Inspect project symbols'] } })
    }
    expect(getToolFullViewComponent('mcp__other__exec')).toBeNull()
})

it('keeps literal tool error tags inside PTC program output', () => {
    const value = block()
    value.tool.result = 'prefix\n<tool_use_error>example</tool_use_error>\nsuffix'
    const Result = getToolResultViewComponent(value.tool.name)
    const { container } = render(<Result block={value} metadata={null} surface="dialog" />)
    expect(container.querySelector('pre')?.textContent).toBe(value.tool.result)
})

it('shows only real child blocks as a collapsible trace, ignoring business data that resembles Task metadata', () => {
    const value = block()
    value.tool.result = { calls: [{ name: 'returned user data' }], totalToolUseCount: 99, totalTokens: 100000 }
    render(<I18nProvider><TraceSection block={value} metadata={null} /></I18nProvider>)
    expect(screen.queryByRole('button')).toBeNull()
    cleanup()
    const child = block('Read')
    child.id = 'child'; child.tool.id = 'child'; child.tool.input = { file_path: '/workspace/project/index.ts' }
    child.tool.result = 'export const value = 1'
    value.children = [child]
    render(<I18nProvider><TraceSection block={value} metadata={null} /></I18nProvider>)
    const trigger = screen.getByRole('button', { name: /Trace/ })
    expect(trigger.textContent).toContain('1 calls')
    expect(trigger.textContent).not.toMatch(/99|100\.0k/)
    fireEvent.click(trigger)
    expect(screen.getByText(/index.ts/)).toBeTruthy()
})
