import { useRef, type FC, type PropsWithChildren } from 'react'
import {
    useAuiState,
    type ReasoningGroupProps,
    type ReasoningMessagePartComponent,
} from '@assistant-ui/react'
import { MarkdownTextPrimitive } from '@assistant-ui/react-markdown'
import { cn } from '@/lib/utils'
import { useOptionalHappyChatContext } from '@/components/AssistantChat/context'
import { ReasoningCard } from './ReasoningCard'
import {
    MARKDOWN_CLASSNAME,
    MARKDOWN_COMPONENTS_BY_LANGUAGE,
    MARKDOWN_PLUGINS,
    MARKDOWN_REHYPE_PLUGINS,
    defaultComponents,
    denyOnlyTransform,
    UriConfirmProvider,
} from '@/components/assistant-ui/markdown-text'

export const Reasoning: ReasoningMessagePartComponent = ({ text, status }) => {
    const previousTextRef = useRef(text)
    const runStartedWithRunningRef = useRef(status.type === 'running')
    const hasTextChangedDuringRunRef = useRef(false)

    // The runtime keeps resumed reasoning history complete until a new output
    // block exists. Once this part is actually running, preserve assistant-ui's
    // typewriter from its first paint. A complete -> running transition with
    // unchanged text is still treated as hydration, not new reasoning output.
    if (status.type !== 'running') {
        runStartedWithRunningRef.current = false
        hasTextChangedDuringRunRef.current = false
    } else if (
        text !== previousTextRef.current
    ) {
        hasTextChangedDuringRunRef.current = true
    }
    const smooth = status.type === 'running'
        && (runStartedWithRunningRef.current || hasTextChangedDuringRunRef.current)

    previousTextRef.current = text

    return (
        <UriConfirmProvider>
            <MarkdownTextPrimitive
                smooth={smooth}
                remarkPlugins={MARKDOWN_PLUGINS}
                rehypePlugins={MARKDOWN_REHYPE_PLUGINS}
                components={defaultComponents}
                componentsByLanguage={MARKDOWN_COMPONENTS_BY_LANGUAGE}
                urlTransform={denyOnlyTransform}
                className={cn(MARKDOWN_CLASSNAME, 'aui-reasoning-content')}
            />
        </UriConfirmProvider>
    )
}

type HappyReasoningGroupProps = PropsWithChildren<
    Partial<Pick<ReasoningGroupProps, 'startIndex' | 'endIndex'>>
>

export const ReasoningGroup: FC<HappyReasoningGroupProps> = ({
    children,
    startIndex = 0,
    endIndex,
}) => {
    const first = useAuiState(state => state.message.parts[startIndex])
    const blockId = first && 'reasoningBlockId' in first && typeof first.reasoningBlockId === 'string'
        ? first.reasoningBlockId : undefined
    const single = useAuiState(state => (endIndex ?? state.message.parts.length - 1) === startIndex)
    const liveReasoningId = useOptionalHappyChatContext()?.liveReasoningId
    const isStreaming = useAuiState((state) => {
        const parts = state.message.parts.slice(startIndex, endIndex === undefined ? undefined : endIndex + 1)
        return parts.some(part => {
            if (part.type !== 'reasoning') return false
            if (liveReasoningId !== undefined && 'reasoningBlockId' in part) {
                return part.reasoningBlockId === liveReasoningId
            }
            return part.status.type === 'running'
        })
    })
    return (
        <ReasoningCard key={blockId} blockId={blockId} active={isStreaming}
            text={single && first?.type === 'reasoning' ? first.text : undefined}
            className="px-1 py-0.5"
        >
            {children}
        </ReasoningCard>
    )
}
