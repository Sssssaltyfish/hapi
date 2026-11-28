import type { ThreadAssistantMessagePart } from '@assistant-ui/react'
import { stripNotifySummaryFooter } from '@hapi/protocol/messages'
import { getBrowserCompletionTitle } from '@/chat/browserCompletion'
import { isToolGroupBlock } from '@/chat/toolGroups'

export function getAssistantCopyText(
    parts: readonly ThreadAssistantMessagePart[],
    options?: { stripNotifySummary?: boolean }
): string {
    const strip = options?.stripNotifySummary === true
    return parts
        .flatMap((part) => {
            if (part.type === 'text') return [part.text]
            if (part.type !== 'tool-call' || part.toolName !== 'ToolGroup' || !isToolGroupBlock(part.artifact)) return []
            return part.artifact.steps?.flatMap(({ block }) => block.kind === 'agent-text' ? [block.text] : []) ?? []
        })
        .map((text) => {
            const trimmed = getBrowserCompletionTitle(text) ?? text.trim()
            return strip ? stripNotifySummaryFooter(trimmed) : trimmed
        })
        .filter((text) => text.length > 0)
        .join('\n\n')
}
