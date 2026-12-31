import { expect, it } from 'vitest'
import { normalizeDecryptedMessage } from '@/chat/normalize'
import { reduceChatBlocks } from '@/chat/reducer'
import { buildVisibleChatBlocks } from '@/chat/toolGroups'
import type { NormalizedMessage } from '@/chat/types'
import { buildMaterializedTimelineRows } from '@/lib/assistant-runtime'
import { StableChatTimeline } from '@/lib/stable-chat-timeline'
import { mergeNativeItems } from './presentation'
import { reconcileLiveItem } from './nativeItemWindow'
import { createNativeItemProjector, projectNativeItems } from './projectNativeItems'
import type { NativeItemEntry, NativeRequest } from './types'

it('retains sent attachment cards after confirmation and when rebuilding daemon history', () => {
    const folder = 'attachments/hapi/' + 'a'.repeat(64) + '/sent/00000000-0000-4000-8000-000000000001/'
    const file = ('C:/data/' + folder + '带 空格.pdf').replaceAll('/', '\\')
    const image = '/data/' + folder + 'image.png'
    const previewUrl = 'data:image/jpeg;base64,/9j/2Q=='
    const plain = 'File "manual.pdf": "/workspace/manual.pdf"'
    const { messages } = projectNativeItems([
        { item: { id: 'doc', type: 'userMessage', content: [
            { type: 'text', text: plain },
            { type: 'text', text: 'File "带 空格.pdf": ' + JSON.stringify(file) },
            { type: 'image', url: previewUrl },
        ] } },
        { item: { id: 'pic', type: 'steeringUserMessage', status: 'accepted', input: [{ type: 'localImage', path: image }] } },
    ], [])
    const { blocks } = reduceChatBlocks(messages.map(normalizeDecryptedMessage).filter((m): m is NormalizedMessage => m !== null), null)
    expect(blocks).toMatchObject([
        { kind: 'user-text', text: plain, attachments: [{ filename: '带 空格.pdf', path: file }, { mimeType: 'image/jpeg', previewUrl }] },
        { kind: 'user-text', text: '', attachments: [{ filename: 'image.png', mimeType: 'image/png', path: image }] },
    ])
})

it('keeps inline media locators across live replay and projects them as attachments', () => {
    const path = 'hapi-inline://locator'
    const inline = { item: { id: 'pic', type: 'userMessage', content: [{ type: 'image', url: 'data:image/jpeg;base64,/9j/2Q==' }] } }
    const media = { item: { id: 'pic', type: 'userMessage', historyMedia: true,
        content: [{ type: 'image', url: path, mimeType: 'image/jpeg' }] } }
    const replay = reconcileLiveItem(media, inline)
    expect(replay.item).toEqual(media.item)
    expect(mergeNativeItems([inline], [media], 'older')[0].item).toEqual(media.item)
    const { messages } = projectNativeItems([replay], [])
    expect(normalizeDecryptedMessage(messages[0])?.content).toMatchObject({
        attachments: [{ path, mimeType: 'image/jpeg', filename: 'image-1.jpeg' }],
    })
})

it('removes a resolved server request from the timeline while retaining its neighboring history', () => {
    const timeline = new StableChatTimeline()
    const show = (requests: NativeRequest[]) => {
        const projection = projectNativeItems([{ startedAtMs: 10, item: { id: 'text', type: 'agentMessage', text: 'Checking' } }], requests)
        const messages = projection.messages.map(normalizeDecryptedMessage).filter((m): m is NormalizedMessage => m !== null)
        const { blocks } = reduceChatBlocks(messages, { requests: projection.requests })
        return timeline.update(buildMaterializedTimelineRows(blocks))
    }
    const initial = show([])
    expect(show([{ id: 7, receivedAt: 20, method: 'item/commandExecution/requestApproval', params: {} }])).toHaveLength(2)
    expect(show([]).map(row => row.message.id)).toEqual(initial.map(row => row.message.id))
})

it('keeps daemon reasoning parts separate and marks only the latest visible part of the active turn', () => {
    const entries: NativeItemEntry[] = [
        { turnId: 'active', item: { id: 'prior', type: 'reasoning', summary: 'One paragraph\n\nAnother paragraph', content: ['hidden'] } },
        { turnId: 'active', item: { id: 'r', type: 'reasoning', summary: ['First', '', 'Third'] } },
        { turnId: 'active', item: { id: 'cmd', type: 'commandExecution', command: 'pwd' } },
    ]
    const project = (source = entries, turnId?: string) => projectNativeItems(source, [], true, undefined, turnId).messages
        .filter(message => message.id === 'native:prior' || message.id.startsWith('native:r'))
    const live = project(entries, 'active')
    expect(live).toMatchObject([
        { id: 'native:prior', content: { content: { data: { message: 'One paragraph\n\nAnother paragraph' } },
            meta: { nativeCodexResponseItemId: 'prior', nativeReasoningSummaryIndex: 0, nativeReasoningActive: false } } },
        { id: 'native:r', content: { content: { data: { message: 'First' } },
            meta: { nativeCodexResponseItemId: 'r', nativeReasoningSummaryIndex: 0, nativeReasoningActive: false } } },
        { id: 'native:r:summary:2', content: { content: { data: { message: 'Third' } },
            meta: { nativeCodexResponseItemId: 'r', nativeReasoningSummaryIndex: 2, nativeReasoningActive: true } } },
    ])
    expect(JSON.stringify(live)).not.toContain('hidden')
    expect(project().at(-1)?.content).toMatchObject({ meta: { nativeReasoningActive: false } })
    const commentary = { turnId: 'active', item: { id: 'comment', type: 'agentMessage', text: 'Continuing', phase: 'commentary' } }
    expect(project([...entries, commentary], 'active').at(-1)?.content).toMatchObject({ meta: { nativeReasoningActive: false } })
})

it('reuses retained messages while active reasoning and async replies stay current', () => {
    const project = createNativeItemProjector()
    const tool = { item: { id: 'tool', type: 'commandExecution', status: 'completed' }, completedAtMs: 2 }
    const question = { item: { id: 'question', type: 'agentMessage', questions: [{ title: 'Continue?' }] } }
    const reasoning = { turnId: 'active', item: { id: 'r', type: 'reasoning', summary: ['Working'] } }
    const initial = project([tool, question, reasoning], [], true, undefined, 'active')
    const messages = new Map(initial.messages.map(message => [message.id, message]))
    expect(initial.requests['native-async:question']).toBeDefined()

    const live = project([tool, question, { ...reasoning }], [], true, undefined, 'active')
    expect(live.messages.find(message => message.id === 'native-async:question:call')).toBe(messages.get('native-async:question:call'))
    expect(live.requests['native-async:question']).toBe(initial.requests['native-async:question'])
    const dismissed = project([tool, question, reasoning], [], true, undefined, 'active', new Set(['native-async:question']))
    expect(dismissed.requests['native-async:question']).toBeUndefined()
    expect(project([tool, question, reasoning], [], true, undefined, 'active').requests['native-async:question']).toBeDefined()

    const nextReasoning = { turnId: 'active', item: { id: 'next', type: 'reasoning', summary: ['Checking'] } }
    const updated = project([tool, question, reasoning, nextReasoning], [], true,
        new Map([[JSON.stringify(['request_user_input_async', 'question', 0]), 'Yes']]), 'active')
    const updatedMessages = new Map(updated.messages.map(message => [message.id, message]))
    expect(updatedMessages.get('native:tool:call')).toBe(messages.get('native:tool:call'))
    expect(updatedMessages.get('native:tool:result')).toBe(messages.get('native:tool:result'))
    expect(updatedMessages.get('native:r')).not.toBe(messages.get('native:r'))
    expect(updatedMessages.get('native:r')?.content).toMatchObject({ meta: { nativeReasoningActive: false } })
    expect(updatedMessages.get('native:next')?.content).toMatchObject({ meta: { nativeReasoningActive: true } })
    expect(updatedMessages.get('native-async:question:result')).toBeDefined()
    expect(updated.requests['native-async:question']).toBeUndefined()
})

it('feeds native text, tools, timestamps and idle asynchronous questions through the existing chat pipeline', () => {
    const projected = projectNativeItems([
        { turnId: 'finished-turn', startedAtMs: 1234, completedAtMs: 1250, item: { id: 'text', type: 'agentMessage', text: '**Native response**', questions: [{ title: 'Continue?', options: ['Yes'] }] } },
        { turnId: 'finished-turn', startedAtMs: 1251, completedAtMs: 1260, item: { id: 'tool', type: 'mcpToolCall', server: 'github', tool: 'search', arguments: { query: 'test' }, result: { text: 'result' }, status: 'completed' } },
    ], [])
    const normalized = projected.messages.map(normalizeDecryptedMessage).filter((message): message is NormalizedMessage => message !== null)
    const reduced = reduceChatBlocks(normalized, { requests: projected.requests })
    expect(projected.messages[0].createdAt).toBe(1234)
    expect(normalized.length).toBe(projected.messages.length)
    expect(reduced.blocks.some(block => block.kind === 'agent-text')).toBe(true)
    expect(reduced.blocks.some(block => block.kind === 'tool-call' && block.tool.name === 'mcp__github__search')).toBe(true)
    expect(projected.requests['native-async:text'].tool).toBe('request_user_input')
})

it('preserves a command locator through chat projection without downgrading a complete result', () => {
    const historyOutput = { source: 'native', turnId: 'turn', itemId: 'cmd' }
    const item = { id: 'cmd', type: 'commandExecution', exitCode: 0, command: 'ls' }
    const preview = { turnId: 'turn', item: { ...item, stdout: 'a…z', historyOutput } }
    const full = { turnId: 'turn', item: { ...item, stdout: 'abcdefz' } }
    const ref = { ...historyOutput, itemId: 'read' }
    const { messages } = projectNativeItems([preview, { turnId: 'turn', item: {
        id: 'read', type: 'mcpToolCall', server: 'fastctx', tool: 'inspect_local_file',
        status: 'completed', historyOutput: ref, result: { content: [{ type: 'text', text: 'a…z' }] },
    } }], [])
    const normalized = messages.map(normalizeDecryptedMessage).filter((message): message is NormalizedMessage => message !== null)
    expect(reduceChatBlocks(normalized, null).blocks).toMatchObject([{
        kind: 'tool-call', tool: { name: 'CodexBash', result: { stdout: 'a…z', historyOutput } },
    }, { kind: 'tool-call', tool: { result: { historyOutput: ref } } }])
    expect(reconcileLiveItem(preview, full).item).toEqual(full.item)
    expect(mergeNativeItems([full], [preview], 'latest')[0].item).toEqual(full.item)
})

it('shows unsuccessful native tools as errors through the shared timeline', () => {
    const { messages } = projectNativeItems([
        { item: { id: 'cmd', type: 'commandExecution', status: 'completed', exitCode: 1, command: 'false' } },
        { item: { id: 'mcp', type: 'mcpToolCall', status: 'failed', error: { message: 'offline' } } },
        { item: { id: 'denied', type: 'commandExecution', status: 'declined' } },
    ], [])
    const normalized = messages.map(normalizeDecryptedMessage).filter((message): message is NormalizedMessage => message !== null)
    expect(reduceChatBlocks(normalized, null).blocks.map(block => block.kind === 'tool-call' && block.tool.state))
        .toEqual(['error', 'error', 'error'])
})

it('keeps native patch paths, diffs and failure output through the chat pipeline', () => {
    const path = 'src/app.ts'
    const change = { path, kind: { type: 'update', move_path: null }, diff: '@@ -1 +1 @@\n-old\n+new' }
    const changes = [change, { ...change, diff: '@@ -1 +1 @@\n-new\n+final' }]
    const projected = projectNativeItems([
        { item: { id: 'patch', type: 'fileChange', changes, status: 'failed', stderr: 'Hunk did not match' } },
    ], [])
    const normalized = projected.messages.map(normalizeDecryptedMessage).filter((message): message is NormalizedMessage => message !== null)
    const reduced = reduceChatBlocks(normalized, { requests: projected.requests })
    expect(reduced.blocks).toMatchObject([{
        kind: 'tool-call',
        tool: {
            name: 'CodexPatch',
            state: 'error',
            input: { changes },
            result: { status: 'failed', stderr: 'Hunk did not match' },
        },
    }])
})

it('folds a streamed Native plan in place and retains the final Markdown without requesting approval', () => {
    const plan = { id: 'plan', type: 'plan', text: '# Draft plan' }
    const draftEntry = { turnId: 'turn', startedAtMs: 100, item: plan }
    const project = createNativeItemProjector()
    const show = (entry: NativeItemEntry, activeTurnId?: string) => {
        const { messages, requests } = project([entry], [], true, undefined, activeTurnId)
        const normalized = messages.map(normalizeDecryptedMessage).filter((message): message is NormalizedMessage => message !== null)
        const { blocks } = reduceChatBlocks(normalized, { requests })
        expect(requests).toEqual({})
        return buildVisibleChatBlocks(blocks, { hasMoreMessages: false, groupingMode: 'grouped', toolGroupsCollapsed: true })
    }
    const draft = show(draftEntry, 'turn')
    expect(draft).toMatchObject([{ kind: 'tool-group', tools: [{ tool: { state: 'running' } }] }])
    expect(show(draftEntry)).toMatchObject([{ kind: 'tool-group', tools: [{ tool: { state: 'completed' } }] }])
    const final = show({ ...draftEntry, itemStreamCompleted: true, item: { ...plan, text: '# Final plan' } }, 'turn')
    expect(final).toMatchObject([{
        kind: 'tool-group', id: draft[0].id, defaultOpen: false,
        tools: [{ tool: { name: 'ExitPlanMode', state: 'completed', input: { plan: '# Final plan' } } }],
    }])
})

it('projects a completed image generation as a media block backed by its native file', () => {
    const savedPath = String.raw`C:\exports\generated image.webp`
    const projected = projectNativeItems([
        { item: { id: 'image', type: 'imageGeneration', status: 'completed', savedPath, result: 'large-image-result' } },
    ], [])
    const normalized = projected.messages.map(normalizeDecryptedMessage).filter((message): message is NormalizedMessage => message !== null)
    const reduced = reduceChatBlocks(normalized, { requests: projected.requests })
    expect(reduced.blocks).toMatchObject([{
        kind: 'generated-image', imageId: 'image', nativeFilePath: savedPath,
        fileName: 'generated image.webp', mimeType: 'image/webp',
    }])
    expect(JSON.stringify(projected.messages)).not.toContain('large-image-result')
})
