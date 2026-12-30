import type { ThreadAssistantMessagePart } from '@assistant-ui/react'
import { getAssistantTextPresentation } from '@/chat/assistantText'
import { isToolGroupBlock } from '@/chat/toolGroups'

export function getAssistantCopyText(
    parts: readonly ThreadAssistantMessagePart[],
    options?: { stripNotifySummary?: boolean }
): string {
    const strip = options?.stripNotifySummary === true
    return parts
        .flatMap((part): { text: string }[] => {
            if (part.type === 'text') return [part]
            if (part.type !== 'tool-call' || part.toolName !== 'ToolGroup' || !isToolGroupBlock(part.artifact)) return []
            return part.artifact.steps?.flatMap(({ block }) => block.kind === 'agent-text' ? [block] : []) ?? []
        })
        .map((source) => {
            const { browserTitle, visibleEnd } = getAssistantTextPresentation(source)
            if (browserTitle) return browserTitle
            return (strip && visibleEnd !== undefined ? source.text.slice(0, visibleEnd) : source.text).trim()
        })
        .filter((text) => text.length > 0)
        .join('\n\n')
}
