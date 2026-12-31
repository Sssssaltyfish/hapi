import { fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, expect, it, vi } from 'vitest'
import type { ReactElement } from 'react'
import type { ChatToolCall, ToolCallBlock } from '@/chat/types'
import { ToolDetailDialogContent } from '@/components/ToolCard/ToolCard'
import { ToolResult } from './views/_results'
import { outputRules } from './outputRules'
import { HappyChatProvider, type HappyChatContextValue } from '@/components/AssistantChat/context'
import { I18nProvider } from '@/lib/i18n-context'

function renderWithI18n(ui: ReactElement) {
    return render(<I18nProvider>{ui}</I18nProvider>)
}

function makeBlock(tool: Partial<ChatToolCall>): ToolCallBlock {
    return {
        kind: 'tool-call',
        id: 'tool-1',
        localId: null,
        createdAt: 0,
        tool: {
            id: 'tool-1',
            name: 'Bash',
            state: 'completed',
            input: { command: 'ls' },
            createdAt: 0,
            startedAt: 0,
            completedAt: 0,
            execStartedAt: null,
            execCompletedAt: null,
            description: null,
            result: 'ok',
            ...tool,
        },
        children: [],
    }
}

describe('ToolDetailDialogContent — shell input rendering', () => {
    it.each(['native', 'runner', 'media'])('keeps %s previews inert and retries the correct full result in the dialog', async source => {
        const native = source === 'native'
        const media = source === 'media'
        const historyOutput = native ? { source, turnId: 'turn', itemId: 'item' } : { source: 'runner', messageId: 'msg', revision: 3 }
        const block = makeBlock(native ? {
            name: 'mcp__fastctx__run', id: 'native:item',
            result: { historyOutput, content: [{ type: 'text', text: 'preview' }] }
        } : media ? {
            name: 'mcp__test__tool',
            result: { historyOutput: { ...historyOutput, kind: 'media' }, content: [{ type: 'text', text: 'preview' }] }
        } : {
            name: 'CodexBash', result: { type: 'exec_command_end', historyOutput, stdout: 'preview' }
        })
        const fetch = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(native ? {
            entry: { turnId: 'turn', item: { type: 'mcpToolCall', server: 'fastctx', tool: 'run', id: 'item',
                result: { content: [{ type: 'text', text: 'complete' }] } } }
        } : media ? { result: { content: [{ type: 'text', text: 'complete' }] } } : { stdout: 'complete' })
        const value = {
            sessionId: 'session', metadata: native ? { nativeCodex: { threadId: 'thread' } } : null,
            api: { getConversationCacheScope: () => ({ key: 'scope' }), getMessageOutput: fetch, getCodexNativeItem: fetch }
        } as unknown as HappyChatContextValue
        const queryClient = new QueryClient()
        const ui = (open: boolean) => <QueryClientProvider client={queryClient}>
            <I18nProvider><HappyChatProvider value={value}>
                <ToolResult block={block} metadata={value.metadata} surface="inline" />
                {open && <ToolDetailDialogContent block={block} metadata={value.metadata} />}
            </HappyChatProvider></I18nProvider>
        </QueryClientProvider>
        const view = render(ui(false))
        expect(screen.getByText('preview')).toBeTruthy()
        expect(view.container.querySelector('[data-hapi-code-copy]')).toBeNull()
        expect(fetch).not.toHaveBeenCalled()
        view.rerender(ui(true))
        fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
        expect(await screen.findByText('complete')).toBeTruthy()
        if (!media) {
            const button = screen.getByRole('button', { name: 'Show raw output' })
            expect(button.nextElementSibling).toHaveAttribute('data-hapi-code-wrap-toggle')
            fireEvent.click(button)
            expect(button).toHaveAttribute('aria-pressed', 'true')
            expect(button.closest('div[data-hapi-code-block]')?.textContent).toContain(native ? 'content' : 'stdout')
            fireEvent.click(button)
            expect(screen.getByText('complete')).toBeTruthy()
        }
        expect(fetch).toHaveBeenCalledTimes(2)
        expect(fetch.mock.calls[1].slice(0, 3)).toEqual(native ? ['thread', 'turn', 'item'] : ['session', 'msg', 3])
        view.unmount()
    })

    it('extracts nested file text literally and lets a rule opt out independently of wrapping', () => {
        const name = 'mcp__fastctx__inspect_local_file'
        const payload = { structuredContent: { files: [{ text: '# line one' }, { text: 'line two' }] } }
        const block = makeBlock({ name, result: { content: [{ text: JSON.stringify(payload) }] } })
        const view = renderWithI18n(<ToolResult block={block} metadata={null} surface="dialog" />)
        expect(screen.getByText('# line one')).toBeTruthy()
        expect(screen.getByText('line two')).toBeTruthy()
        const saved = outputRules.read()
        view.unmount()
        try {
            outputRules.set('Bash = .output')
            const fallback = renderWithI18n(<ToolResult block={block} metadata={null} surface="dialog" />)
            expect(screen.queryByRole('button', { name: 'Show raw output' })).toBeNull()
            expect(fallback.container.textContent).toContain('structuredContent')
            fallback.unmount()
        } finally { outputRules.set(saved) }
    })

    it('renders the OpenCode bash command as a Command code block (not raw JSON)', () => {
        renderWithI18n(
            <ToolDetailDialogContent
                block={makeBlock({
                    name: 'bash',
                    input: { command: 'ls -la /tmp', cwd: '/workspace/demo', description: 'List files' },
                })}
                metadata={null}
            />
        )

        // Exactly one 'Input' label: the section heading (no JSON block title).
        expect(screen.getByText('Command')).toBeTruthy()
        expect(screen.getByText('ls -la /tmp')).toBeTruthy()
        expect(screen.getAllByText('Input')).toHaveLength(1)
    })

    it('renders the OpenCode command-name card (execute kind) as a Command code block', () => {
        renderWithI18n(
            <ToolDetailDialogContent
                block={makeBlock({
                    // OpenCode v2 titles the call after the raw command; the
                    // shell signal is the `execute` native kind on the wire.
                    name: 'ls',
                    nativeKind: 'execute',
                    input: { command: 'ls', description: 'List demo files', cwd: '/workspace/demo' },
                })}
                metadata={null}
            />
        )

        expect(screen.getByText('Command')).toBeTruthy()
        expect(screen.getByText('ls')).toBeTruthy()
        expect(screen.queryByText('cwd')).toBeNull()
        expect(screen.getAllByText('Input')).toHaveLength(1)
    })

    it('renders the shell result with line breaks preserved, not as markdown links', () => {
        const { container } = renderWithI18n(
            <ToolDetailDialogContent
                block={makeBlock({
                    name: 'ls',
                    nativeKind: 'execute',
                    input: { command: 'ls', description: 'List demo files' },
                    result: { output: 'README.md\npackage.json\nsrc\n', metadata: { status: 'completed', truncated: false, exit: 0 } },
                })}
                metadata={null}
            />
        )

        // Terminal result view (same as the canonical Bash card): monospace
        // preformatted output. The generic markdown view would collapse the
        // lines onto one and autolink the file names.
        expect(container.querySelector('pre')).not.toBeNull()
        expect(container.querySelector('a')).toBeNull()
        expect(container.textContent).toContain('README.md')
        expect(container.textContent).toContain('package.json')
        expect(container.textContent).toContain('src')
    })

    it('keeps the canonical Bash command block unchanged', () => {
        renderWithI18n(
            <ToolDetailDialogContent
                block={makeBlock({ name: 'Bash', input: { command: 'echo hi' } })}
                metadata={null}
            />
        )

        expect(screen.getByText('Command')).toBeTruthy()
        expect(screen.getByText('echo hi')).toBeTruthy()
        expect(screen.getAllByText('Input')).toHaveLength(1)
    })

    it('keeps the CodexBash command block unchanged', () => {
        renderWithI18n(
            <ToolDetailDialogContent
                block={makeBlock({ name: 'CodexBash', input: { command: 'cat README.md' } })}
                metadata={null}
            />
        )

        expect(screen.getByText('Command')).toBeTruthy()
        expect(screen.getByText('cat README.md')).toBeTruthy()
    })

    it.each([{ cmd: ['git', 'status'] }, { commandLine: 'git status' }, { command_line: 'git status' }])(
        'renders shell inputs recognized by minimal previews as commands in details (%j)',
        input => {
            renderWithI18n(<ToolDetailDialogContent block={makeBlock({ input })} metadata={null} />)
            expect(screen.getByText('Command')).toBeTruthy()
            expect(screen.getByText('git status')).toBeTruthy()
        }
    )

    it('still renders raw JSON for non-shell tools', () => {
        const { container } = renderWithI18n(
            <ToolDetailDialogContent
                block={makeBlock({ name: 'Read', input: { file_path: 'src/a.ts' } })}
                metadata={null}
            />
        )

        expect(screen.queryByText('Command')).toBeNull()
        // Section heading plus the JSON block title.
        expect(screen.getAllByText('Input')).toHaveLength(2)
        expect(container.textContent).toContain('file_path')
    })
})
