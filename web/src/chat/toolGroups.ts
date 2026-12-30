import { isObject } from '@hapi/protocol'
import { getLiveReasoningStreamId } from '@hapi/protocol/messages'
import type { DecryptedMessage } from '@/types/api'
import { isAgentActivityEvent, type AgentEventBlock, type AgentReasoningBlock, type AgentTextBlock, type ChatBlock, type RoundSummary, type ToolCallBlock } from '@/chat/types'
import { getBlockBrowserTitle } from '@/chat/assistantText'
import { getCodexCommandActions, isCodexExplorationTool } from '@/chat/codexCommandPresentation'
import { isSubagentToolName } from '@/chat/subagentTool'
import { isAskUserQuestionToolName } from '@/components/ToolCard/askUserQuestion'
import { isRequestUserInputToolName } from '@/components/ToolCard/requestUserInput'
import { getInputStringAny, getTerminalCommand } from '@/lib/toolInputUtils'
import { isAgyPtcToolName } from '@/chat/agyPtc'
import { claudeTaskSummary } from '@/chat/claudeTasks'
import { resolveToolNameAlias } from '@/components/ToolCard/toolNameAliases'

export type ToolGroupActionKind = 'read' | 'search' | 'command' | 'mutation' | 'web' | 'other'
export type ToolGroupingMode = 'grouped' | 'classified' | 'legacy'

export type ToolGroupSummary = {
    totalTools: number
    countsByKind: Record<ToolGroupActionKind, number>
    fileTargets: string[]
    commandTargets: string[]
    searchTargets: string[]
    urlTargets: string[]
    otherTargets: string[]
    errorCount: number
    runningCount: number
    pendingCount: number
}

type ToolGroupStep = AgentEventBlock | AgentReasoningBlock | AgentTextBlock
export type ToolGroupEntry = ToolCallBlock | ToolGroupStep

export type ToolGroupBlock = {
    kind: 'tool-group'
    id: string
    createdAt: number
    invokedAt?: number | null
    firstToolId?: string
    lastToolId?: string
    tools: ToolCallBlock[]
    steps?: { beforeToolIndex: number; block: ToolGroupStep }[]
    defaultOpen: boolean
    historyState: 'complete' | 'needs-older-history'
    needsOlderHistory: boolean
    activityTitle?: string | null
    presentationMode?: 'default' | 'codex-exploration'
    roundSummary?: RoundSummary
    summary: ToolGroupSummary
}

export type VisibleChatBlock = ChatBlock | ToolGroupBlock

export type VisibleChatBlockRole = 'user' | 'assistant' | 'system'

/**
 * The role a block renders under in the thread. `@assistant-ui/react` joins
 * adjacent assistant-role blocks into a single card, so this also determines
 * how many rows a run of blocks actually produces on screen.
 */
export function visibleBlockRole(block: VisibleChatBlock): VisibleChatBlockRole {
    if (block.kind === 'user-text') return 'user'
    if (block.kind === 'agent-event') return 'system'
    if (block.kind === 'cli-output') return block.source === 'user' ? 'user' : 'assistant'
    return 'assistant'
}

export type ToolGroupingPreferences = {
    groupingMode?: ToolGroupingMode
    groupReasoning?: boolean
}

type ToolGroupingOptions = ToolGroupingPreferences & {
    hasMoreMessages: boolean
    previousGroups?: ToolGroupBlock[]
    previousGroupingMode?: ToolGroupingMode
    /** An existing assistant row cannot contain a standalone system message. */
    insideAssistantRow?: boolean
    codexExplorationCollapsed?: boolean
    toolGroupsCollapsed?: boolean
}

const PLAN_TOOL_NAMES = new Set([
    'todowrite',
    'updateplan',
    'cursorcreateplan',
    'codexreasoning',
    'taskcreate', 'taskget', 'tasklist', 'taskupdate',
])

const AGENT_TOOL_NAMES = new Set([
    'codexagent',
    'cursortask',
    'teamcreate',
    'teamdelete',
    'sendmessage',
    'agytasklog',
    'agyasynctask',
    'spawnagent',
    'sendinput',
    'resumeagent',
    'followuptask',
    'waitagent',
    'closeagent',
    'interruptagent',
    'listagents'
])

const INTERACTIVE_TOOL_NAMES = new Set([
    'codexpermission'
])

const READ_TOOL_NAMES = new Set([
    'skill',
    'read',
    'notebookread',
    'readfile',
    'viewfile',
    'fileread'
])

const SEARCH_TOOL_NAMES = new Set([
    'toolsearch',
    'search',
    'grep',
    'glob',
    'ls',
    'listdir',
    'listfiles',
    'searchfiles',
    'grepsearch',
    'contentsearch'
])

const COMMAND_TOOL_NAMES = new Set([
    'bash',
    'codexbash',
    'shell',
    'shellcommand',
    'runshellcommand',
    'runcommand',
    'executecommand',
    'terminal'
])

const MUTATION_TOOL_NAMES = new Set([
    'edit',
    'multiedit',
    'write',
    'notebookedit',
    'codexpatch',
    'codexdiff',
    'editfile',
    'writefile',
    'replacefilecontent',
    'writetofile',
    'applypatch',
    'patch'
])

const WEB_TOOL_NAMES = new Set([
    'webfetch',
    'websearch',
    'fetchurl',
    'openurl',
    'urlfetch'
])

const READ_NATIVE_KINDS = new Set(['read', 'readfile', 'fileread', 'view', 'viewfile'])
const SEARCH_NATIVE_KINDS = new Set(['search', 'grep', 'find', 'glob'])
const COMMAND_NATIVE_KINDS = new Set(['execute', 'shell', 'bash', 'run', 'runshell', 'runshellcommand', 'cmd', 'terminal', 'command'])
const MUTATION_NATIVE_KINDS = new Set(['edit', 'write', 'writefile', 'replace', 'fileedit', 'modify', 'patch'])
const WEB_NATIVE_KINDS = new Set(['web', 'fetch', 'webfetch', 'websearch', 'openurl'])

function normalizeToolIdentifier(value: string | null | undefined): string {
    return value?.trim().toLowerCase().replace(/[^a-z0-9]+/g, '') ?? ''
}

function pushUnique(target: string[], value: string | null): void {
    if (!value) return
    if (target.includes(value)) return
    target.push(value)
}

export function getToolGroupActionKind(block: ToolCallBlock): ToolGroupActionKind {
    if (isAgyPtcToolName(block.tool.name)) return 'other'
    const codexActions = getCodexCommandActions(block)
    if (codexActions.length > 0) {
        if (codexActions.some((action) => action.type === 'unknown')) return 'command'
        if (codexActions.some((action) => action.type === 'search')) return 'search'
        return 'read'
    }

    const nativeKind = normalizeToolIdentifier(block.tool.nativeKind)
    if (WEB_NATIVE_KINDS.has(nativeKind)) return 'web'
    if (READ_NATIVE_KINDS.has(nativeKind)) return 'read'
    if (SEARCH_NATIVE_KINDS.has(nativeKind)) return 'search'
    if (COMMAND_NATIVE_KINDS.has(nativeKind)) return 'command'
    if (MUTATION_NATIVE_KINDS.has(nativeKind)) return 'mutation'

    const name = normalizeToolIdentifier(resolveToolNameAlias(block.tool.name))
    if (WEB_TOOL_NAMES.has(name)) return 'web'
    if (READ_TOOL_NAMES.has(name)) return 'read'
    if (SEARCH_TOOL_NAMES.has(name)) return 'search'
    if (COMMAND_TOOL_NAMES.has(name)) return 'command'
    if (MUTATION_TOOL_NAMES.has(name)) return 'mutation'
    return 'other'
}

// Literal CodexBash check: its parsed command can classify as read/search
// while the card is still a terminal card.
export function isTerminalToolBlock(block: ToolCallBlock): boolean {
    return block.tool.name === 'CodexBash' || getToolGroupActionKind(block) === 'command'
}

function getPrimaryFileTarget(block: ToolCallBlock): string | null {
    return getInputStringAny(block.tool.input, ['file_path', 'path', 'file', 'filePath', 'notebook_path', 'name'])
}

function getPrimarySearchTarget(block: ToolCallBlock): string | null {
    return getInputStringAny(block.tool.input, ['pattern', 'query'])
}

function getPrimaryUrlTarget(block: ToolCallBlock): string | null {
    return getInputStringAny(block.tool.input, ['url'])
}

function getPrimaryOtherTarget(block: ToolCallBlock): string | null {
    const task = claudeTaskSummary(block.tool.name, block.tool.input)
    if (task) return task.detail ?? task.title
    if (isAgyPtcToolName(block.tool.name)) {
        return getInputStringAny(block.tool.input, ['title', 'toolSummary']) ?? 'PTC'
    }
    const fileTarget = getPrimaryFileTarget(block)
    if (fileTarget) return fileTarget

    const searchTarget = getPrimarySearchTarget(block)
    if (searchTarget) return searchTarget

    const commandTarget = getTerminalCommand(block.tool.input)
    if (commandTarget) return commandTarget

    const urlTarget = getPrimaryUrlTarget(block)
    if (urlTarget) return urlTarget

    return block.tool.name
}

function summarizeToolGroup(tools: ToolCallBlock[]): ToolGroupSummary {
    const countsByKind: Record<ToolGroupActionKind, number> = {
        read: 0,
        search: 0,
        command: 0,
        mutation: 0,
        web: 0,
        other: 0
    }
    const fileTargets: string[] = []
    const commandTargets: string[] = []
    const searchTargets: string[] = []
    const urlTargets: string[] = []
    const otherTargets: string[] = []
    let errorCount = 0
    let runningCount = 0
    let pendingCount = 0

    for (const tool of tools) {
        const kind = getToolGroupActionKind(tool)
        countsByKind[kind] += 1

        if (tool.tool.state === 'error') {
            errorCount += 1
        } else if (tool.tool.state === 'running') {
            runningCount += 1
        } else if (tool.tool.state === 'pending') {
            pendingCount += 1
        }

        if (kind === 'read' || kind === 'mutation') {
            pushUnique(fileTargets, getPrimaryFileTarget(tool))
            continue
        }
        if (kind === 'search') {
            pushUnique(searchTargets, getPrimarySearchTarget(tool))
            continue
        }
        if (kind === 'command') {
            pushUnique(commandTargets, getTerminalCommand(tool.tool.input))
            continue
        }
        if (kind === 'web') {
            pushUnique(urlTargets, getPrimaryUrlTarget(tool) ?? getPrimarySearchTarget(tool))
            continue
        }
        pushUnique(otherTargets, getPrimaryOtherTarget(tool))
    }

    return {
        totalTools: tools.length,
        countsByKind,
        fileTargets,
        commandTargets,
        searchTargets,
        urlTargets,
        otherTargets,
        errorCount,
        runningCount,
        pendingCount,
    }
}

export function isInteractiveToolBlock(block: ToolCallBlock): boolean {
    const permission = block.tool.permission
    const hasTerminalPermissionReason = (
        permission?.status === 'denied' || permission?.status === 'canceled'
    ) && Boolean(permission.reason)

    return INTERACTIVE_TOOL_NAMES.has(normalizeToolIdentifier(block.tool.name))
        || permission?.status === 'pending'
        || hasTerminalPermissionReason
        || isAskUserQuestionToolName(block.tool.name)
        || isRequestUserInputToolName(block.tool.name)
        || block.children.some(child => child.kind === 'tool-call' && isInteractiveToolBlock(child))
}

export function isPlanProposalTool(name: string): boolean {
    const normalized = normalizeToolIdentifier(name)
    return normalized === 'exitplanmode' || normalized === 'cursorcreateplan'
}

export function isUserShellTool(block: ToolCallBlock): boolean {
    return getInputStringAny(block.tool.input, ['command_source', 'commandSource'])?.toLowerCase() === 'usershell'
}

export function isEligibleForToolGrouping(block: ToolCallBlock, groupingMode?: ToolGroupingMode): boolean {
    if (isInteractiveToolBlock(block) || isUserShellTool(block)) return false
    const name = normalizeToolIdentifier(block.tool.name)
    if (name === 'agyerror' || name === 'codexreasoning') return false
    if (groupingMode === undefined) {
        return !isPlanProposalTool(block.tool.name) && !PLAN_TOOL_NAMES.has(name)
            && !isSubagentToolName(block.tool.name) && !AGENT_TOOL_NAMES.has(name)
    }
    return groupingMode !== 'legacy'
}

function blockMetadata(block: ChatBlock): Record<string, unknown> | undefined {
    return block.meta && typeof block.meta === 'object' ? block.meta as Record<string, unknown> : undefined
}

function codexTurnId(block: ChatBlock): string | undefined {
    const turnId = blockMetadata(block)?.codexTurnId
    return typeof turnId === 'string' ? turnId : undefined
}

export function isNativeCodexReasoning(block: AgentReasoningBlock): boolean {
    return blockMetadata(block)?.nativeCodexRecord === true
}

export function isActiveNativeCodexReasoning(block: AgentReasoningBlock): boolean {
    return blockMetadata(block)?.nativeReasoningActive === true
}

/** Resolve once against the entire timeline, never against the last row of a group. */
export function getLiveReasoningId(blocks: readonly ChatBlock[], messages: readonly DecryptedMessage[], turnStartedAt: number) {
    const latest = blocks.findLast(block => block.kind === 'agent-reasoning')
    if (!latest) return null
    // A daemon summary can still be active alongside parallel tools.
    if (isNativeCodexReasoning(latest)) return isActiveNativeCodexReasoning(latest) ? latest.id : null
    if (latest !== blocks.at(-1)) return null
    const sourceId = latest.sourceMessageIds?.at(-1)
    const source = messages.findLast(message => message.id === sourceId)
    if (!source || source.createdAt < turnStartedAt) return null
    return getLiveReasoningStreamId(source.content) === latest.id ? latest.id : null
}

function getGroupingEntry(block: ChatBlock, groupingMode: ToolGroupingMode | undefined, groupReasoning: boolean): ToolGroupEntry | null {
    // Without a browser preference use the cross-client projection: only
    // tool calls can be group members. Other activity keeps its own row.
    if (groupingMode === undefined) {
        return block.kind === 'tool-call' && isEligibleForToolGrouping(block) ? block : null
    }
    switch (block.kind) {
        case 'tool-call':
            if (block.tool.name === 'CodexReasoning') return groupReasoning && !isInteractiveToolBlock(block) ? block : null
            return isEligibleForToolGrouping(block, groupingMode) ? block : null
        case 'agent-reasoning': return groupReasoning ? block : null
        case 'agent-text': return getBlockBrowserTitle(block) ? block : null
        case 'agent-event': return isAgentActivityEvent(block.event) ? block : null
        case 'user-text':
        case 'cli-output':
        case 'generated-image':
        case 'codex-review':
            return null
        default:
            block satisfies never
            return null
    }
}

type GroupingFamily = 'default' | 'codex-exploration' | 'exploration' | 'agent' | 'plan' | ToolGroupActionKind

function getGroupingFamily(block: ToolGroupEntry, groupingMode?: ToolGroupingMode): GroupingFamily | undefined {
    if (block.kind !== 'tool-call' || block.tool.name === 'CodexReasoning') return undefined
    if (groupingMode === 'grouped') return 'default'
    if (isCodexExplorationTool(block)) return 'codex-exploration'
    if (groupingMode !== 'classified') return 'default'
    const name = normalizeToolIdentifier(block.tool.name)
    if (isPlanProposalTool(block.tool.name) || PLAN_TOOL_NAMES.has(name)) return 'plan'
    if (isSubagentToolName(block.tool.name) || AGENT_TOOL_NAMES.has(name)) return 'agent'
    const kind = getToolGroupActionKind(block)
    return kind === 'read' || kind === 'search' ? 'exploration' : kind
}

export function getToolGroupEntries(group: ToolGroupBlock): readonly ToolGroupEntry[] {
    if (!group.steps?.length) return group.tools
    const entries: ToolGroupEntry[] = []
    let cursor = 0
    for (const step of group.steps) {
        entries.push(...group.tools.slice(cursor, step.beforeToolIndex), step.block)
        cursor = step.beforeToolIndex
    }
    entries.push(...group.tools.slice(cursor))
    return entries
}

export function getToolGroupEntryAnchor(entry: ToolGroupEntry): string {
    return `${entry.kind === 'tool-call' ? 'tool' : entry.kind}:${entry.id}`
}

function createToolGroupId(
    entries: readonly ToolGroupEntry[],
    needsOlderHistory: boolean,
    previousGroups: ToolGroupBlock[],
    groupingFamily: GroupingFamily,
    groupingMode?: ToolGroupingMode
): string {
    const firstId = entries[0].id
    const lastId = entries[entries.length - 1].id
    const previous = previousGroups.find((group) => {
        const previousEntries = getToolGroupEntries(group)
        return previousEntries[0]?.id === firstId || previousEntries.at(-1)?.id === lastId
    })
    if (previous) {
        return previous.id
    }

    const boundaryId = needsOlderHistory ? lastId : firstId
    return groupingMode === 'classified' && groupingFamily !== 'default'
        ? `tool-group:${groupingFamily}:${boundaryId}`
        : `tool-group:${boundaryId}`
}

export function isToolGroupBlock(block: unknown): block is ToolGroupBlock {
    return isObject(block) && block.kind === 'tool-group' && typeof block.id === 'string' && Array.isArray(block.tools)
}

export function buildVisibleChatBlocks(
    blocks: ChatBlock[],
    options: ToolGroupingOptions
): VisibleChatBlock[] {
    const { groupingMode } = options
    if (groupingMode === 'legacy') return blocks
    const visibleBlocks: VisibleChatBlock[] = []
    const groupReasoning = options.groupReasoning ?? true
    const previousGroups = options.previousGroupingMode == null || options.previousGroupingMode === groupingMode
        ? (options.previousGroups ?? [])
        : []

    for (let index = 0; index < blocks.length; index += 1) {
        const block = blocks[index]
        const entry = getGroupingEntry(block, groupingMode, groupReasoning)
        if (!entry) {
            visibleBlocks.push(block)
            continue
        }

        let groupingFamily = getGroupingFamily(entry, groupingMode)
        const turnId = codexTurnId(entry)
        const entries = [entry]
        let cursor = index + 1
        while (cursor < blocks.length) {
            const candidate = getGroupingEntry(blocks[cursor], groupingMode, groupReasoning)
            if (!candidate || turnId !== codexTurnId(candidate)) break
            // Runner transcripts have user/text boundaries even without native turn IDs.
            // Native activity with missing turn metadata cannot be joined safely.
            if (turnId === undefined && (entry.kind !== 'tool-call' || candidate.kind !== 'tool-call')
                && (blockMetadata(entry)?.nativeCodexRecord || blockMetadata(candidate)?.nativeCodexRecord)) {
                break
            }
            const candidateFamily = getGroupingFamily(candidate, groupingMode)
            if (groupingFamily && candidateFamily && candidateFamily !== groupingFamily) break
            groupingFamily ??= candidateFamily
            entries.push(candidate)
            cursor += 1
        }

        // A clipped window can leave an activity from an existing group at
        // either edge. Keep the assistant group so the same source does not
        // acquire a second identity as a system row.
        const clippedActivityGroup = entries.length === 1 && entry.kind === 'agent-event'
            && ((index === 0 && options.hasMoreMessages) || cursor === blocks.length)
            ? previousGroups.find(group => group.steps?.some(({ block }) => block.kind === 'agent-event' && block.id === entry.id))
            : undefined
        const isStandaloneProposal = entry.kind === 'tool-call' && isPlanProposalTool(entry.tool.name)
        // A recovered message can split a cached group. Keep a stranded
        // activity as a group part so the row retains its event and child link.
        // The other half of the split can still inherit the original group ID.
        const isolatedActivityId = options.insideAssistantRow && entries.length === 1 && entry.kind === 'agent-event'
            ? `tool-group:activity:${entry.id}` : undefined
        if (entries.length < 2 && !isStandaloneProposal && groupingFamily !== 'codex-exploration' && !clippedActivityGroup && !isolatedActivityId) {
            visibleBlocks.push(block)
            continue
        }

        const tools: ToolCallBlock[] = []
        const steps: NonNullable<ToolGroupBlock['steps']> = []
        let reasoningRoundSummary: RoundSummary | undefined
        for (const member of entries) {
            if (member.kind === 'tool-call') tools.push(member)
            else steps.push({ beforeToolIndex: tools.length, block: member })
            if (member.kind === 'agent-reasoning') reasoningRoundSummary ??= member.roundSummary
        }
        const startsAtOldestVisibleBoundary = visibleBlocks.length === 0
        const needsOlderHistory = options.hasMoreMessages && startsAtOldestVisibleBoundary
        const previousBlock = visibleBlocks.at(-1)
        const heading = entry.kind === 'tool-call' && entry.tool.name === 'CodexReasoning' ? entry : previousBlock
        const activityTitle = heading?.kind === 'tool-call' && heading.tool.name === 'CodexReasoning'
            ? getInputStringAny(heading.tool.input, ['title'])
            : null
        visibleBlocks.push({
            kind: 'tool-group',
            id: isolatedActivityId ?? clippedActivityGroup?.id
                ?? createToolGroupId(entries, needsOlderHistory, previousGroups, groupingFamily ?? 'default', groupingMode),
            createdAt: entry.createdAt,
            invokedAt: entry.invokedAt,
            firstToolId: tools[0]?.id,
            lastToolId: tools.at(-1)?.id,
            tools,
            ...(steps.length ? { steps } : {}),
            defaultOpen: (options.toolGroupsCollapsed
                ?? (groupingFamily === 'codex-exploration' ? options.codexExplorationCollapsed : undefined)) === false,
            historyState: needsOlderHistory ? 'needs-older-history' : 'complete',
            needsOlderHistory,
            activityTitle,
            presentationMode: groupingFamily === 'codex-exploration' ? groupingFamily : clippedActivityGroup?.presentationMode ?? 'default',
            roundSummary: tools[0]?.roundSummary ?? reasoningRoundSummary,
            summary: summarizeToolGroup(tools)
        })
        index = cursor - 1
    }

    return visibleBlocks
}
