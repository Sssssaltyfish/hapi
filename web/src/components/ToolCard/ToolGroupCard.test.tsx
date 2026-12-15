import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ToolCallBlock } from '@/chat/types'
import { buildVisibleChatBlocks, getLiveReasoningId, getToolGroupEntries, isToolGroupBlock, type ToolGroupBlock } from '@/chat/toolGroups'
import {
    HappyChatProvider,
    type OlderHistoryLoadResult
} from '@/components/AssistantChat/context'
import { getToolGroupTiming, ToolGroupCard } from '@/components/ToolCard/ToolGroupCard'
import { I18nProvider } from '@/lib/i18n-context'
import type { TerminalToolDisplayMode } from '@/hooks/useToolDisplayPreferences'

function makeToolBlock(id: string, name: string, input: unknown = {}): ToolCallBlock {
    return {
        kind: 'tool-call',
        id,
        localId: null,
        createdAt: 1,
        invokedAt: null,
        tool: {
            id,
            name,
            state: 'completed',
            input,
            createdAt: 1,
            startedAt: 1,
            completedAt: 2,
            execStartedAt: null,
            execCompletedAt: null,
            description: null,
            result: { content: 'done' },
            permission: undefined,
        },
        children: [],
    }
}

function makeGroup(overrides: Partial<ToolGroupBlock> = {}): ToolGroupBlock {
    const tools = overrides.tools ?? [
        makeToolBlock('read-1', 'Read', { file_path: 'repo/src/a.ts' }),
        makeToolBlock('bash-1', 'Bash', { command: 'bun test' })
    ]
    return {
        kind: 'tool-group',
        id: 'tool-group:read-1',
        createdAt: 1,
        invokedAt: null,
        firstToolId: tools[0].id,
        lastToolId: tools[tools.length - 1].id,
        tools,
        defaultOpen: false,
        historyState: 'complete',
        needsOlderHistory: false,
        summary: {
            totalTools: tools.length,
            countsByKind: {
                read: 1,
                search: 0,
                command: 1,
                mutation: 0,
                web: 0,
                other: 0,
            },
            fileTargets: ['repo/src/a.ts'],
            commandTargets: ['bun test'],
            searchTargets: [],
            urlTargets: [],
            otherTargets: [],
            errorCount: 0,
            runningCount: 0,
            pendingCount: 0,
        },
        ...overrides,
    }
}

function renderCard(block: ToolGroupBlock, options?: {
    loadOlder?: () => Promise<OlderHistoryLoadResult>
    hasMore?: boolean
    isSyncingTail?: boolean
    isLoadingMore?: boolean
    displayMode?: TerminalToolDisplayMode
    codexPlan?: { id: string; implement: () => Promise<void> }
}) {
    const loadOlderMessagesPreservingScroll = options?.loadOlder
        ?? vi.fn(async () => 'terminal-stop' as const)
    const ui = (nextBlock: ToolGroupBlock, displayMode = options?.displayMode ?? 'compact', sessionId = 'session-1') => (
        <I18nProvider>
            <HappyChatProvider value={{
                api: { implementCodexPlan: options?.codexPlan?.implement } as never,
                sessionId,
                metadata: { path: 'repo', host: 'local', ...(options?.codexPlan ? { flavor: 'codex' } : {}) },
                codexPlanProposalId: options?.codexPlan?.id,
                liveReasoningId: getLiveReasoningId(getToolGroupEntries(nextBlock), [], 0),
                terminalToolDisplayMode: displayMode,
                showSessionSummaryInChat: false,
                disabled: false,
                onRefresh: vi.fn(),
                hasMoreMessages: options?.hasMore ?? false,
                isSyncingTail: options?.isSyncingTail ?? false,
                isLoadingMoreMessages: options?.isLoadingMore ?? false,
                loadOlderMessagesPreservingScroll,
            }}>
                <ToolGroupCard key={nextBlock.id} block={nextBlock} metadata={{ path: 'repo', host: 'local' }} />
            </HappyChatProvider>
        </I18nProvider>
    )
    const view = render(ui(block))
    return { ...view, rerenderGroup: (nextBlock: ToolGroupBlock, displayMode?: TerminalToolDisplayMode, sessionId?: string) => view.rerender(ui(nextBlock, displayMode, sessionId)) }
}

describe('ToolGroupCard', () => {
    afterEach(() => {
        cleanup()
    })

    it.each(['minimal', 'compact', 'detailed'] as const)('reveals plan Markdown in %s view and keeps the active action visible while folded', async displayMode => {
        const plan = makeToolBlock('proposal', 'ExitPlanMode', { plan: '# Review the settings\n\n- Confirm the behavior.' })
        const [block] = buildVisibleChatBlocks([plan], { hasMoreMessages: false, groupingMode: 'grouped', toolGroupsCollapsed: true })
        if (!isToolGroupBlock(block)) throw new Error('expected proposal group')
        const implement = vi.fn(async () => {})
        renderCard(block, { displayMode, codexPlan: { id: plan.tool.id, implement } })

        const toggle = screen.getByRole('button', { name: /plan proposal/i })
        expect(toggle).toHaveAttribute('aria-expanded', 'false')
        expect(screen.queryByText('Confirm the behavior.')).not.toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: 'Implement plan' }))
        await waitFor(() => expect(implement).toHaveBeenCalledWith('session-1', plan.tool.id))
        fireEvent.click(toggle)
        expect(await screen.findByRole('heading', { name: 'Review the settings' })).toBeInTheDocument()
        expect(screen.getByText('Confirm the behavior.')).toBeInTheDocument()
    })

    it('renders a collapsed target-first header', () => {
        const view = renderCard(makeGroup())

        expect(screen.getByRole('button', { name: /inspect a\.ts/i })).toHaveAttribute('aria-expanded', 'false')
        expect(screen.getByText('Run 1')).toBeInTheDocument()
        expect(screen.getByText('Read 1')).toBeInTheDocument()
        expect(screen.queryByText('2 actions')).not.toBeInTheDocument()
        expect(screen.getByText('Run 1')).toHaveClass('text-xs', 'font-normal', 'text-[var(--app-hint)]')
        expect(screen.queryByText('src/a.ts')).not.toBeInTheDocument()
        expect(screen.queryByText('bun test')).not.toBeInTheDocument()

        expect(view.container.innerHTML).toContain('bg-[var(--app-tool-group-bg)]')
    })

    it('folds a browser completion with its tools and keeps the next reply outside', async () => {
        const text = { kind: 'agent-text' as const, id: 'browser', createdAt: 2, localId: null,
            text: '::browser-complete{title="Checked available browser connections"}' }
        const reply = { ...text, id: 'reply', text: 'The page is up.' }
        const [group, next] = buildVisibleChatBlocks([makeToolBlock('open', 'WebFetch'), text, reply], {
            hasMoreMessages: false, groupingMode: 'grouped', groupReasoning: false,
        })
        expect(next).toBe(reply)
        if (!isToolGroupBlock(group)) throw new Error('expected a mixed tool group')
        renderCard(group)
        const header = screen.getByRole('button', { expanded: false })
        expect(header).toHaveTextContent('Browser · 1')
        expect(screen.queryByText('Checked available browser connections')).toBeNull()
        fireEvent.click(header)
        const title = await screen.findByText('Checked available browser connections')
        expect(title.closest('[data-hapi-scroll-anchor]')).toHaveAttribute('data-hapi-scroll-anchor', 'agent-text:browser')
    })

    it('previews current Native reasoning and remembers an expanded reasoning card across group collapse', async () => {
        const group = makeGroup({ steps: [
            { beforeToolIndex: 0, block: {
                kind: 'agent-reasoning', id: 'details', localId: null, createdAt: 1,
                text: '**Detailed plan**\n\nCheck the earlier settings.', meta: { nativeCodexRecord: true },
            } },
            { beforeToolIndex: 1, block: {
                kind: 'agent-reasoning', id: 'current', localId: null, createdAt: 1,
                text: '**Reviewing results**', meta: { nativeCodexRecord: true, nativeReasoningActive: true },
            } },
        ] })
        const view = renderCard(group, { displayMode: 'minimal' })
        const header = screen.getByRole('button', { name: /Reviewing results/ })
        expect(header).toHaveAttribute('aria-expanded', 'false')
        expect(within(header).getByText('Reviewing results').tagName).toBe('STRONG')

        fireEvent.click(header)
        expect(header).toHaveAttribute('aria-expanded', 'true')
        expect(within(header).getByText('Reviewing results')).toBeVisible()
        const detail = await screen.findByRole('button', { name: 'Reasoning' })
        fireEvent.click(detail)
        expect(await screen.findByText('Check the earlier settings.')).toBeVisible()
        const inline = view.container.querySelector('[data-hapi-native-reasoning="inline"]')
        expect(inline).toHaveTextContent('Reviewing results')
        expect(inline?.parentElement?.parentElement).toHaveAttribute('data-hapi-scroll-anchor', 'agent-reasoning:current')

        fireEvent.click(header)
        const steps = group.steps?.map(step => ({ ...step, block: { ...step.block, meta: { nativeCodexRecord: true, nativeReasoningActive: false } } }))
        view.rerenderGroup({ ...group, steps })
        expect(header).toHaveTextContent('Inspect a.ts')
        expect(header).not.toHaveTextContent('Reviewing results')
        fireEvent.click(header)
        expect(await screen.findByRole('button', { name: 'Reasoning' })).toHaveAttribute('aria-expanded', 'true')
    })

    it('summarizes minimal groups while keeping actual single-line commands in expanded rows', async () => {
        renderCard(makeGroup({ presentationMode: 'codex-exploration', tools: [
            makeToolBlock('read', 'CodexBash', { command: ['cat', 'README.md'], parsed_cmd: [{ type: 'read', path: 'README.md', name: 'README.md' }] }),
            makeToolBlock('test', 'Bash', { command: 'bun test' }),
        ] }), { displayMode: 'minimal' })
        const header = screen.getByRole('button', { expanded: false })
        expect(header).toHaveTextContent('Explored')
        expect(header).not.toHaveTextContent('cat README.md')
        expect(header).not.toHaveTextContent('bun test')
        expect(screen.getByText('Explored')).toHaveClass('truncate', 'whitespace-nowrap')
        expect(screen.getByText('2 actions')).toBeInTheDocument()
        expect(screen.queryByText('Duration')).not.toBeInTheDocument()
        fireEvent.click(header)
        const row = await screen.findByRole('button', { name: 'bun test' })
        const command = within(row).getByText('bun test')
        expect(command).toHaveClass('truncate', 'whitespace-nowrap')
        fireEvent.click(row)
        expect(screen.getByRole('dialog')).toHaveTextContent('bun test')
        expect(screen.getByRole('dialog')).toHaveTextContent('done')
    })

    it('shows specialized and generic tool previews only inside an expanded detailed group', async () => {
        const code = 'return 17'
        const group = makeGroup({ tools: [
            makeToolBlock('ptc', 'Run mcp_agy-ptc_vm_exec', { title: 'Inspect project', code }),
            makeToolBlock('lookup', 'mcp__example__lookup', { query: 'example query' }),
        ] })
        const view = renderCard(group, { displayMode: 'detailed' })
        expect(screen.queryByText(code)).toBeNull()
        fireEvent.click(screen.getByRole('button', { expanded: false }))
        const member = () => view.container.querySelector('[data-hapi-scroll-anchor="tool:ptc"]')
        const lookup = () => view.container.querySelector('[data-hapi-scroll-anchor="tool:lookup"]')
        await waitFor(() => expect(member()).toHaveTextContent(code))
        expect(lookup()).toHaveTextContent('example query')
        expect(lookup()).toHaveTextContent('done')
        view.rerenderGroup(group, 'compact')
        expect(member()).toHaveTextContent('Inspect project')
        expect(member()).not.toHaveTextContent(code)
        expect(lookup()).not.toHaveTextContent('done')
        expect(screen.getByRole('button', { expanded: true })).toBeInTheDocument()
    })

    it.each(['minimal', 'compact', 'detailed'] as const)('uses the shared default-collapse preference in %s and preserves manual state across density changes', async (displayMode) => {
        const tools = [makeToolBlock('read', 'Read', { file_path: 'repo/a.ts' }), makeToolBlock('bash', 'Bash', { command: 'bun test' })]
        const group = (collapsed: boolean) => {
            const block = buildVisibleChatBlocks(tools, { hasMoreMessages: false, toolGroupsCollapsed: collapsed })[0]
            if (!isToolGroupBlock(block)) throw new Error('expected tool group')
            return block
        }
        const view = renderCard(group(true), { displayMode })
        expect(screen.getByRole('button', { expanded: false })).toBeInTheDocument()
        view.rerenderGroup(group(false))
        const header = screen.getByRole('button', { expanded: true })
        await waitFor(() => expect(view.container.querySelector('[data-hapi-scroll-anchor="tool:bash"]')).toHaveTextContent('bun test'))
        fireEvent.click(header)
        expect(header).toHaveAttribute('aria-expanded', 'false')
        view.rerenderGroup(group(false), displayMode === 'minimal' ? 'detailed' : 'minimal')
        expect(screen.getByRole('button', { expanded: false })).toBeInTheDocument()
    })

    it('keeps manual expansion across regrouping and remounts, then resets for preference and session changes', () => {
        const original = makeGroup()
        const view = renderCard(original)
        fireEvent.click(screen.getByRole('button', { expanded: false }))
        const prepended = makeToolBlock('older', 'Read', { file_path: 'repo/older.ts' })
        const regrouped = makeGroup({ id: 'regrouped', tools: [prepended, ...original.tools] })
        view.rerenderGroup(regrouped)
        expect(screen.getByRole('button', { expanded: true })).toBeInTheDocument()
        expect(screen.getByText('bun test')).toBeInTheDocument()

        // After trimming the original members, the surviving regrouped member retains the choice.
        const trimmed = makeGroup({ id: 'trimmed', tools: [prepended] })
        view.rerenderGroup(trimmed)
        expect(screen.getByRole('button', { expanded: true })).toBeInTheDocument()
        view.rerenderGroup({ ...trimmed, defaultOpen: true })
        view.rerenderGroup(trimmed)
        expect(screen.getByRole('button', { expanded: false })).toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { expanded: false }))
        view.rerenderGroup(trimmed, 'detailed', 'session-2')
        expect(screen.getByRole('button', { expanded: false })).toBeInTheDocument()
        view.rerenderGroup(trimmed, 'detailed', 'session-1')
        expect(screen.getByRole('button', { expanded: false })).toBeInTheDocument()
    })

    it('keeps expansion and remounts display-only while continuous history loading is available', () => {
        const loadOlder = vi.fn(async () => 'terminal-stop' as const)
        const block = makeGroup({ defaultOpen: true, needsOlderHistory: true, historyState: 'needs-older-history' })
        const view = renderCard(block, { hasMore: true, loadOlder })
        expect(screen.getByRole('button', { expanded: true })).toBeInTheDocument()
        expect(loadOlder).not.toHaveBeenCalled()
        fireEvent.click(screen.getByRole('button', { expanded: true }))
        fireEvent.click(screen.getByRole('button', { expanded: false }))
        expect(screen.getByRole('button', { expanded: true })).toBeInTheDocument()
        expect(screen.getByText('bun test')).toBeInTheDocument()
        expect(loadOlder).not.toHaveBeenCalled()
        view.rerenderGroup({ ...block, id: 'remounted' })
        expect(screen.getByRole('button', { expanded: true })).toBeInTheDocument()
        expect(loadOlder).not.toHaveBeenCalled()
    })

    it('derives completed group wall-clock timing from the earliest start and latest finish', () => {
        const first = makeToolBlock('read-1', 'Read')
        first.tool.startedAt = 1_000
        first.tool.completedAt = 2_000
        const second = makeToolBlock('bash-1', 'Bash')
        second.tool.startedAt = 1_500
        second.tool.completedAt = 4_000

        expect(getToolGroupTiming([first, second], 10_000)).toEqual({
            startedAt: 1_000,
            completedAt: 4_000,
            durationMs: 3_000,
            running: false,
        })
    })

    it('shows group start, live duration, and a spinner while collapsed and running', () => {
        const startedAt = Date.now() - 5_000
        const completed = makeToolBlock('read-1', 'Read')
        completed.tool.startedAt = startedAt
        completed.tool.completedAt = startedAt + 1_000
        const running = makeToolBlock('bash-1', 'Bash')
        running.tool.state = 'running'
        running.tool.startedAt = startedAt + 1_000
        running.tool.completedAt = null

        const group = makeGroup({
            tools: [completed, running],
            summary: {
                ...makeGroup().summary,
                runningCount: 1,
            },
        })
        const view = renderCard(group)

        expect(screen.getByText(/5\.0s|6\.0s/)).toBeInTheDocument()
        expect(screen.queryByText('Started')).not.toBeInTheDocument()
        expect(screen.queryByText('Finished')).not.toBeInTheDocument()
        expect(screen.getByText(/5\.0s|6\.0s/).parentElement).toHaveClass('items-center')
        expect(screen.getByText(/5\.0s|6\.0s/).parentElement).toHaveClass('shrink-0')
        expect(within(view.container).getByLabelText('Running')).toBeInTheDocument()
    })

    it('shows only the duration in the collapsed header after every tool finishes', () => {
        const startedAt = Date.now() - 4_000
        const first = makeToolBlock('read-1', 'Read')
        first.tool.startedAt = startedAt
        first.tool.completedAt = startedAt + 1_000
        const second = makeToolBlock('bash-1', 'Bash')
        second.tool.startedAt = startedAt + 1_000
        second.tool.completedAt = startedAt + 4_000

        renderCard(makeGroup({ tools: [first, second] }))

        expect(screen.getByText('4.0s')).toBeInTheDocument()
        expect(screen.queryByText('Started')).not.toBeInTheDocument()
        expect(screen.queryByText('Finished')).not.toBeInTheDocument()
        expect(screen.getByText('4.0s').parentElement).toHaveClass('items-center')
        expect(screen.getByText('4.0s').parentElement).toHaveClass('shrink-0')
    })

    it('expands to show compact rows and opens a detail dialog per row', async () => {
        const view = renderCard(makeGroup())
        const groupToggle = within(view.container).getByRole('button', { name: /inspect a\.ts/i })

        expect(view.container.querySelector('svg[data-state="closed"]')).toBeInTheDocument()
        fireEvent.click(groupToggle)
        expect(groupToggle).toHaveAttribute('aria-expanded', 'true')
        expect(view.container.querySelector('svg[data-state="open"]')).toBeInTheDocument()
        expect(screen.getByText('Run 1')).toBeInTheDocument()
        expect(screen.getByText('Read 1')).toBeInTheDocument()
        expect(screen.queryByText('2 actions')).not.toBeInTheDocument()
        expect(screen.getByText('src/a.ts')).toBeInTheDocument()
        expect(screen.getByText('bun test')).toBeInTheDocument()

        const firstRowButton = await within(view.container).findByRole('button', { name: /src\/a\.ts/i })
        fireEvent.click(firstRowButton)

        await waitFor(() => {
            expect(screen.getByRole('dialog')).toBeInTheDocument()
        })
        const dialog = screen.getByRole('dialog')
        expect(screen.getAllByText('src/a.ts')[0]).toBeInTheDocument()
        expect(within(dialog).getAllByText('Input').length).toBeGreaterThan(0)
        expect(within(dialog).getAllByText('Result').length).toBeGreaterThan(0)
        expect(within(dialog).getByRole('heading').parentElement).toHaveClass('text-left')
        expect(within(dialog).getByRole('button', { name: 'Close' })).toHaveClass('top-2')
    })

    it('shows structured Codex exploration actions by default without a generic action count', () => {
        const tools = [
            makeToolBlock('codex-read', 'CodexBash', {
                command: 'cat package.json',
                command_actions: [{
                    type: 'read',
                    command: 'cat package.json',
                    name: 'package.json',
                    path: '/repo/package.json'
                }]
            }),
            makeToolBlock('codex-search', 'CodexBash', {
                command: 'rg nativeTitle web/src',
                command_actions: [{
                    type: 'search',
                    command: 'rg nativeTitle web/src',
                    query: 'nativeTitle',
                    path: 'web/src'
                }]
            })
        ]
        const view = renderCard(makeGroup({
            tools,
            defaultOpen: true,
            presentationMode: 'codex-exploration',
            summary: {
                totalTools: 2,
                countsByKind: { read: 0, search: 0, command: 2, mutation: 0, web: 0, other: 0 },
                fileTargets: [],
                commandTargets: ['cat package.json', 'rg nativeTitle web/src'],
                searchTargets: [],
                urlTargets: [],
                otherTargets: [],
                errorCount: 0,
                runningCount: 0,
                pendingCount: 0,
            }
        }))

        expect(within(view.container).getByRole('button', { name: /^explored\b/i })).toHaveAttribute('aria-expanded', 'true')
        expect(screen.getByText('Read')).toBeInTheDocument()
        expect(screen.getByText('package.json')).toBeInTheDocument()
        expect(screen.getByText('Search')).toBeInTheDocument()
        expect(screen.getByText('nativeTitle in web/src')).toBeInTheDocument()
        expect(screen.queryByText('2 actions')).not.toBeInTheDocument()
    })

    it('uses a neutral header for all-generic tool groups without duplicate counters', () => {
        const tools = Array.from({ length: 25 }, (_, index) => makeToolBlock(`tool-${index + 1}`, 'Tool', { name: `Tool ${index + 1}` }))
        const view = renderCard(makeGroup({
            tools,
            summary: {
                totalTools: tools.length,
                countsByKind: {
                    read: 0,
                    search: 0,
                    command: 0,
                    mutation: 0,
                    web: 0,
                    other: tools.length,
                },
                fileTargets: [],
                commandTargets: [],
                searchTargets: [],
                urlTargets: [],
                otherTargets: tools.map((tool) => tool.tool.name),
                errorCount: 0,
                runningCount: 0,
                pendingCount: 0,
            },
        }))

        expect(screen.getByRole('button', { name: /tool activity/i })).toBeInTheDocument()
        expect(screen.getByText('25 actions')).toBeInTheDocument()
        expect(screen.queryByText('Use tool +24')).not.toBeInTheDocument()
        expect(screen.queryByText('Tool 25')).not.toBeInTheDocument()

        fireEvent.click(within(view.container).getByRole('button', { name: /tool activity/i }))

        expect(screen.getAllByText('Tool').length).toBeGreaterThan(0)
        expect(screen.getByText('Tool 1')).toBeInTheDocument()
    })

})
