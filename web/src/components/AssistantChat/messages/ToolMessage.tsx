import { useCallback, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import type { ToolCallMessagePartProps } from '@assistant-ui/react'
import type { AgentReasoningBlock, ChatBlock } from '@/chat/types'
import type { GeneratedImageBlock, ToolCallBlock } from '@/chat/types'
import { isToolGroupBlock } from '@/chat/toolGroups'
import { isObject, safeStringify } from '@hapi/protocol'
import { isSubagentToolName } from '@/chat/subagentTool'
import { ToolGroupCard } from '@/components/ToolCard/ToolGroupCard'
import { EventMessage } from '@/components/AssistantChat/messages/EventMessage'
import { NativeReasoning } from '@/components/AssistantChat/messages/NativeReasoning'
import { CodeBlock } from '@/components/CodeBlock'
import { MarkdownRenderer } from '@/components/MarkdownRenderer'
import { MessageStatusIndicator } from '@/components/AssistantChat/messages/MessageStatusIndicator'
import { ToolCard } from '@/components/ToolCard/ToolCard'
import { useHappyChatContext } from '@/components/AssistantChat/context'
import { CliOutputBlock } from '@/components/CliOutputBlock'
import { UserBubbleContent, getUserBubbleClassName, shouldShowMessageStatus } from '@/components/AssistantChat/messages/user-bubble'
import { ImagePreview } from '@/components/ImagePreview'
import { FileIcon } from '@/components/FileIcon'
import { useTranslation } from '@/lib/use-translation'
import { inlineMediaLabelKey, isInlineAudioMimeType, isInlineImageMimeType, isInlineVideoMimeType } from '@/lib/generatedInlineMedia'
import { InlineMediaPlayer } from './InlineMediaPlayer'
import { getBrowserCompletionTitle } from '@/chat/browserCompletion'
import { BrowserCompletion } from './BrowserCompletion'
import { mediaSourceCacheKey, useMediaSource } from '@/hooks/useMediaSource'

function isToolCallBlock(value: unknown): value is ToolCallBlock {
    if (!isObject(value)) return false
    if (value.kind !== 'tool-call') return false
    if (typeof value.id !== 'string') return false
    if (value.localId !== null && typeof value.localId !== 'string') return false
    if (typeof value.createdAt !== 'number') return false
    if (!Array.isArray(value.children)) return false
    if (!isObject(value.tool)) return false
    if (typeof value.tool.name !== 'string') return false
    if (!('input' in value.tool)) return false
    if (value.tool.description !== null && typeof value.tool.description !== 'string') return false
    if (value.tool.state !== 'pending' && value.tool.state !== 'running' && value.tool.state !== 'completed' && value.tool.state !== 'error') return false
    return true
}

function isAgentReasoningBlock(value: unknown): value is AgentReasoningBlock {
    return isObject(value) && value.kind === 'agent-reasoning' && typeof value.id === 'string' && typeof value.text === 'string'
}

function isGeneratedImageBlock(value: unknown): value is GeneratedImageBlock {
    if (!isObject(value)) return false
    if (value.kind !== 'generated-image') return false
    if (typeof value.id !== 'string') return false
    if (typeof value.imageId !== 'string') return false
    if (value.nativeFilePath !== undefined && typeof value.nativeFilePath !== 'string') return false
    if (typeof value.fileName !== 'string') return false
    if (value.mimeType !== null && typeof value.mimeType !== 'string') return false
    return true
}

const MIN_INLINE_IMAGE_DIMENSION = 64

/** Scale tiny icons up for readability without exploding skinny/tall images. */
export function computeTinyImageScale(width: number, height: number): number {
    const maxDim = Math.max(width, height)
    if (width <= 0 || height <= 0 || maxDim >= MIN_INLINE_IMAGE_DIMENSION) {
        return 1
    }
    return Math.min(MIN_INLINE_IMAGE_DIMENSION / maxDim, 16)
}

/** Exported for generated-media fetch and renderer tests. */
export function GeneratedImageCard(props: { block: GeneratedImageBlock }) {
    const { api, sessionId, metadata } = useHappyChatContext()
    const { imageId, nativeFilePath, fileName, mimeType } = props.block
    const { t } = useTranslation()
    const [sizing, setSizing] = useState<{ url: string; style: CSSProperties }>()
    const [loadMedia, setLoadMedia] = useState(false)
    const isVideo = isInlineVideoMimeType(mimeType)
    const isAudio = isInlineAudioMimeType(mimeType)
    const isImage = isInlineImageMimeType(mimeType)
    const isFile = !isVideo && !isAudio && !isImage
    const mediaLabel = t(inlineMediaLabelKey(mimeType))
    const mediaHeader = t('media.displayed.header', { label: mediaLabel, fileName })
    const load = useCallback((signal: AbortSignal) => {
        return isFile
            ? api.getGeneratedImageBlob(sessionId, imageId)
            : api.createSessionMediaUrl(sessionId, nativeFilePath
                ? { path: nativeFilePath, mimeType: mimeType ?? 'image/png' }
                : { generatedImageId: imageId }, signal)
    }, [api, sessionId, imageId, nativeFilePath, mimeType, isFile])
    const cacheKey = !isFile
        ? mediaSourceCacheKey(api, sessionId, nativeFilePath
            ? { path: nativeFilePath, mimeType: mimeType ?? 'image/png' }
            : { generatedImageId: imageId }, metadata?.nativeCodex)
        : undefined
    const { url: mediaUrl, error, retry, isFetching, onPlaybackError, sourceRevision } = useMediaSource(isFile && !loadMedia ? null : load, cacheKey)
    const cardRef = useRef<HTMLDivElement>(null)
    const restoreFocusRef = useRef(false)

    useLayoutEffect(() => {
        if (mediaUrl && restoreFocusRef.current && document.activeElement === document.body) {
            cardRef.current?.querySelector<HTMLElement>(
                '[data-image-preview-trigger], a[data-hapi-generated-media-download="true"], video, audio'
            )?.focus({ preventScroll: true })
        }
        if (mediaUrl) restoreFocusRef.current = false
    }, [mediaUrl])

    return (
        <div
            ref={cardRef}
            className="w-fit max-w-[92%] rounded-2xl border border-[var(--app-border)] bg-[var(--app-tool-card-bg)] p-3"
            data-hapi-generated-media-id={props.block.imageId}
            data-hapi-generated-media-file-name={props.block.fileName}
            data-hapi-generated-media-loaded={isFile && mediaUrl ? 'true' : undefined}
        >
            <div className="mb-2 min-w-0 truncate text-xs font-medium text-[var(--app-hint)]">
                {mediaHeader}
            </div>
            {mediaUrl ? (
                isVideo ? (
                    <div className="flex min-h-32 items-center justify-center rounded-xl bg-[var(--app-subtle-bg)]">
                        <InlineMediaPlayer src={mediaUrl} label={fileName} video onError={onPlaybackError} sourceRevision={sourceRevision} />
                    </div>
                ) : isAudio ? (
                    <InlineMediaPlayer src={mediaUrl} label={fileName} video={false} onError={onPlaybackError} sourceRevision={sourceRevision} />
                ) : isFile ? (
                    <a
                        href={mediaUrl}
                        download={props.block.fileName}
                        data-hapi-generated-media-download="true"
                        className="flex items-center gap-3 rounded-xl border border-[var(--app-border)] bg-[var(--app-subtle-bg)] px-4 py-3 text-sm font-medium text-[var(--app-fg)]"
                    >
                        <FileIcon fileName={props.block.fileName} size={24} />
                        <span className="min-w-0 truncate">Download {props.block.fileName}</span>
                    </a>
                ) : (
                    <div className="flex w-fit max-w-full items-center justify-center rounded-xl bg-[var(--app-subtle-bg)]">
                        <ImagePreview
                            src={mediaUrl}
                            fileName={props.block.fileName}
                            label={props.block.fileName}
                            galleryId={`chat-media:${sessionId}`}
                            sourceRevision={sourceRevision}
                            imageLoading="lazy"
                            referrerPolicy="no-referrer"
                            onError={onPlaybackError}
                            onLoad={({ currentTarget }) => {
                                const scale = computeTinyImageScale(currentTarget.naturalWidth, currentTarget.naturalHeight)
                                if (scale !== 1) setSizing({ url: mediaUrl, style: {
                                    width: currentTarget.naturalWidth * scale, height: currentTarget.naturalHeight * scale,
                                } })
                            }}
                            buttonClassName="block max-h-[min(28rem,60vh)] max-w-full cursor-zoom-in rounded-xl text-left"
                            imageClassName="max-h-[min(28rem,60vh)] max-w-full rounded-xl object-contain"
                            imageStyle={sizing?.url === mediaUrl ? sizing.style : undefined}
                        />
                    </div>
                )
            ) : error ? (
                <div className="flex min-h-32 w-72 max-w-full flex-col items-center justify-center gap-1 rounded-xl border border-[var(--app-border)] bg-[var(--app-subtle-bg)] px-4 py-3 text-center text-sm text-[var(--app-hint)]">
                    <span>{t('media.displayed.unavailable', { label: mediaLabel })}</span>
                    <button
                        type="button"
                        // Share Turn snapshots copy markup without React handlers, so the
                        // sanitizer drops this action and keeps the message above it.
                        data-hapi-share-action="true"
                        aria-busy={isFetching ? 'true' : undefined}
                        aria-disabled={isFetching || undefined}
                        onFocus={() => { restoreFocusRef.current = true }}
                        onBlur={() => { restoreFocusRef.current = false }}
                        onClick={() => { if (!isFetching) retry() }}
                        className="rounded text-xs font-medium text-[var(--app-fg)] underline underline-offset-2 transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] aria-disabled:opacity-60"
                    >
                        {t('media.displayed.retry')}
                    </button>
                </div>
            ) : isFile && !loadMedia ? (
                <button
                    type="button"
                    onClick={() => setLoadMedia(true)}
                    data-hapi-generated-media-download={isFile ? 'true' : undefined}
                    className="flex h-48 w-72 max-w-full items-center justify-center rounded-xl border border-[var(--app-border)] bg-[var(--app-subtle-bg)] text-sm font-medium text-[var(--app-fg)]"
                >
                    Prepare download
                </button>
            ) : (
                <div className="h-48 w-72 max-w-full animate-pulse rounded-xl bg-[var(--app-subtle-bg)]" />
            )}
        </div>
    )
}

function isPendingPermissionBlock(block: ChatBlock): boolean {
    return block.kind === 'tool-call' && block.tool.permission?.status === 'pending'
}

function splitTaskChildren(block: ToolCallBlock): { pending: ChatBlock[]; rest: ChatBlock[] } {
    const pending: ChatBlock[] = []
    const rest: ChatBlock[] = []

    for (const child of block.children) {
        if (isPendingPermissionBlock(child)) {
            pending.push(child)
        } else {
            rest.push(child)
        }
    }

    return { pending, rest }
}

function HappyNestedBlockList(props: {
    blocks: ChatBlock[]
}) {
    const ctx = useHappyChatContext()

    return (
        <div className="flex flex-col gap-3">
            {props.blocks.map((block) => {
                if (block.kind === 'user-text') {
                    const status = block.status
                    const canRetry = status === 'failed' && typeof block.localId === 'string' && Boolean(ctx.onRetryMessage)
                    const onRetry = canRetry ? () => ctx.onRetryMessage!(block.localId!) : undefined
                    const showStatus = shouldShowMessageStatus(status)

                    return (
                        <div key={`user:${block.id}`} className={getUserBubbleClassName(status)}>
                            <div className="flex items-start gap-2">
                                <div className="min-w-0 flex-1">
                                    <UserBubbleContent text={block.text} />
                                </div>
                                {showStatus ? (
                                    <div className="happy-message-actions-first-line shrink-0">
                                        <MessageStatusIndicator status={status} onRetry={onRetry} />
                                    </div>
                                ) : null}
                            </div>
                        </div>
                    )
                }

                if (block.kind === 'agent-text') {
                    const browserTitle = getBrowserCompletionTitle(block.text)
                    return (
                        <div key={`agent:${block.id}`} className={browserTitle ? 'py-1' : 'px-1'}>
                            {browserTitle ? <BrowserCompletion title={browserTitle} /> : <MarkdownRenderer content={block.text} />}
                        </div>
                    )
                }

                if (block.kind === 'cli-output') {
                    const alignClass = block.source === 'user' ? 'ml-auto w-full max-w-[92%]' : ''
                    return (
                        <div key={`cli:${block.id}`} className="px-1 min-w-0 max-w-full overflow-x-hidden">
                            <div className={alignClass}>
                                <CliOutputBlock text={block.text} />
                            </div>
                        </div>
                    )
                }

                if (block.kind === 'generated-image') {
                    return (
                        <div key={`generated-image:${block.id}`} className="px-1">
                            <GeneratedImageCard block={block} />
                        </div>
                    )
                }

                if (block.kind === 'agent-event') {
                    return (
                        <div key={`event:${block.id}`} className="py-1">
                            <EventMessage event={block.event} />
                        </div>
                    )
                }

                if (block.kind === 'tool-call') {
                    const isTask = isSubagentToolName(block.tool.name)
                    const hideChildren = block.tool.name === 'CodexAgent'
                    const taskChildren = isTask ? splitTaskChildren(block) : null

                    return (
                        <div key={`tool:${block.id}`} data-hapi-share-exclude="true" className="py-1">
                            <ToolCard
                                api={ctx.api}
                                sessionId={ctx.sessionId}
                                metadata={ctx.metadata}
                                terminalToolDisplayMode={ctx.terminalToolDisplayMode}
                                disabled={ctx.disabled}
                                onDone={ctx.onRefresh}
                                block={block}
                            />
                            {!hideChildren && block.children.length > 0 ? (
                                isTask ? (
                                    <>
                                        {taskChildren && taskChildren.pending.length > 0 ? (
                                            <div className="mt-2 pl-3">
                                                <HappyNestedBlockList blocks={taskChildren.pending} />
                                            </div>
                                        ) : null}
                                        {taskChildren && taskChildren.rest.length > 0 ? (
                                            <details className="mt-2">
                                                <summary className="cursor-pointer text-xs text-[var(--app-hint)]">
                                                    Task details ({taskChildren.rest.length})
                                                </summary>
                                                <div className="mt-2 pl-3">
                                                    <HappyNestedBlockList blocks={taskChildren.rest} />
                                                </div>
                                            </details>
                                        ) : null}
                                    </>
                                ) : (
                                    <div className="mt-2 pl-3">
                                        <HappyNestedBlockList blocks={block.children} />
                                    </div>
                                )
                            ) : null}
                        </div>
                    )
                }

                return null
            })}
        </div>
    )
}

export function HappyToolMessage(props: ToolCallMessagePartProps) {
    const ctx = useHappyChatContext()
    const artifact = props.artifact

    if (props.toolName === 'HapiNativeReasoning' && isAgentReasoningBlock(artifact)) {
        return <NativeReasoning block={artifact} active={ctx.liveReasoningId === artifact.id} className="px-1 py-0.5" />
    }

    if (isToolGroupBlock(artifact)) {
        return (
            <div data-hapi-share-exclude="true" className="py-1 min-w-0 max-w-full overflow-x-hidden">
                <ToolGroupCard
                    block={artifact}
                    metadata={ctx.metadata}
                />
            </div>
        )
    }

    if (isGeneratedImageBlock(artifact)) {
        return (
            <div className="py-1 min-w-0 max-w-full overflow-x-hidden">
                <GeneratedImageCard block={artifact} />
            </div>
        )
    }

    if (!isToolCallBlock(artifact)) {
        const argsText = typeof props.argsText === 'string' ? props.argsText.trim() : ''
        const hasArgsText = argsText.length > 0
        const hasResult = props.result !== undefined
        const resultText = hasResult ? safeStringify(props.result) : ''

        return (
            <div data-hapi-share-exclude="true" className="py-1 min-w-0 max-w-full overflow-x-hidden">
                <div className="overflow-hidden rounded-[20px] bg-[var(--app-tool-card-bg)] p-3 shadow-none">
                    <div className="flex items-center gap-2 text-xs">
                        <div className="font-mono text-[var(--app-tool-card-accent)]">
                            Tool: {props.toolName}
                        </div>
                        {props.isError ? (
                            <span className="text-red-500">Error</span>
                        ) : null}
                        {props.status.type === 'running' && !hasResult ? (
                            <span className="text-[var(--app-hint)]">Running…</span>
                        ) : null}
                    </div>

                    {hasArgsText ? (
                        <div className="mt-2">
                            <CodeBlock code={argsText} language="json" title="Input" />
                        </div>
                    ) : null}

                    {hasResult ? (
                        <div className="mt-2">
                            <CodeBlock code={resultText} language={typeof props.result === 'string' ? 'text' : 'json'} title="Output" />
                        </div>
                    ) : null}
                </div>
            </div>
        )
    }

    const block = artifact
    const isTask = isSubagentToolName(block.tool.name)
    const hideChildren = block.tool.name === 'CodexAgent'
    const taskChildren = isTask ? splitTaskChildren(block) : null

    return (
        <div data-hapi-share-exclude="true" className="py-1 min-w-0 max-w-full overflow-x-hidden">
            <ToolCard
                api={ctx.api}
                sessionId={ctx.sessionId}
                metadata={ctx.metadata}
                terminalToolDisplayMode={ctx.terminalToolDisplayMode}
                disabled={ctx.disabled}
                onDone={ctx.onRefresh}
                block={block}
            />
            {!hideChildren && block.children.length > 0 ? (
                isTask ? (
                    <>
                        {taskChildren && taskChildren.pending.length > 0 ? (
                            <div className="mt-2 pl-3">
                                <HappyNestedBlockList blocks={taskChildren.pending} />
                            </div>
                        ) : null}
                        {taskChildren && taskChildren.rest.length > 0 ? (
                            <details className="mt-2">
                                <summary className="cursor-pointer text-xs text-[var(--app-hint)]">
                                    Task details ({taskChildren.rest.length})
                                </summary>
                                <div className="mt-2 pl-3">
                                    <HappyNestedBlockList blocks={taskChildren.rest} />
                                </div>
                            </details>
                        ) : null}
                    </>
                ) : (
                    <div className="mt-2 pl-3">
                        <HappyNestedBlockList blocks={block.children} />
                    </div>
                )
            ) : null}
        </div>
    )
}
