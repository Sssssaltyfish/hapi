import { memo, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type PropsWithChildren, type UIEvent } from 'react'
import ReactMarkdown from 'react-markdown'
import { MarkdownRenderer } from '@/components/MarkdownRenderer'
import { consumeCodeWrapScroll } from '@/lib/code-wrap-scroll'
import { useOptionalHappyChatContext, useReasoningExpansionState } from '@/components/AssistantChat/context'
import { DisclosureChevron, DisclosureContent } from '@/components/ui/disclosure'
import { useReasoningOpen } from '@/hooks/useReasoningCollapse'
import { useTranslation } from '@/lib/use-translation'
import { cn } from '@/lib/utils'

const INLINE_PREVIEW_ELEMENTS = ['strong', 'em', 'code']

export const ReasoningPreview = memo(function ReasoningPreview({ text }: { text: string }) {
    return (
        <ReactMarkdown allowedElements={INLINE_PREVIEW_ELEMENTS} unwrapDisallowed>
            {text.trim().split(/\r\n?|\n/, 1)[0]}
        </ReactMarkdown>
    )
})

type ReasoningCardProps = PropsWithChildren<{
    blockId?: string
    text?: string
    active: boolean
    className?: string
}>

export const ReasoningCard = memo(function ReasoningCard({ blockId, text: body, active, className, children }: ReasoningCardProps) {
    const { t } = useTranslation()
    const defaultOpen = useReasoningOpen(active)
    const expansion = useReasoningExpansionState()
    const panelId = useId()
    const widthRef = useRef<HTMLDivElement>(null)
    const previewRef = useRef<HTMLSpanElement>(null)
    const [fits, setFits] = useState(true)
    const [manualOpen, setManualOpen] = useState(() => blockId ? expansion?.get(blockId) : undefined)
    const text = body?.trim() ?? ''
    const hasBlockStructure = /[\r\n]|^(?:[-*+]|\d+[.)])\s|^(?:```|~~~)/.test(text)
    const canPreview = !!text && !hasBlockStructure
    const inline = canPreview && fits
    const open = manualOpen ?? defaultOpen
    const textToMeasure = typeof ResizeObserver === 'undefined' ? text : null

    useLayoutEffect(() => {
        const frame = widthRef.current
        const preview = previewRef.current
        if (!frame || !preview) return
        if (typeof ResizeObserver === 'undefined') {
            const available = frame.getBoundingClientRect().width
            if (available > 0) setFits(preview.getBoundingClientRect().width <= available)
            return
        }

        let frameWidth: number | undefined
        let previewWidth: number | undefined
        const observer = new ResizeObserver(entries => {
            for (const entry of entries) {
                if (entry.target === frame) frameWidth = entry.contentRect.width
                if (entry.target === preview) previewWidth = entry.contentRect.width
            }
            if (frameWidth !== undefined && frameWidth > 0 && previewWidth !== undefined) {
                setFits(previewWidth <= frameWidth)
            }
        })
        observer.observe(frame)
        observer.observe(preview)
        return () => observer.disconnect()
    }, [textToMeasure, canPreview])

    return (
        <div
            data-hapi-scroll-anchor={blockId ? `agent-reasoning:${blockId}` : undefined}
            data-hapi-quote-body="true"
            data-hapi-share-exclude="true"
            className={cn('min-w-0', className)}
        >
            <div ref={widthRef} className="relative min-w-0 overflow-hidden">
                {canPreview && (
                    <span
                        ref={previewRef}
                        data-hapi-reasoning={inline ? 'inline' : undefined}
                        aria-hidden={inline ? undefined : true}
                        className={cn('aui-reasoning-content block w-max whitespace-nowrap',
                            !inline && 'pointer-events-none invisible absolute left-0 top-0 select-none')}
                    >
                        <ReasoningPreview text={text} />
                    </span>
                )}
                {!inline && (
                    <div data-hapi-reasoning="disclosure" className="aui-reasoning-group overflow-hidden rounded-2xl bg-[var(--app-reasoning-bg)]">
                        <button
                            type="button"
                            aria-expanded={open}
                            aria-controls={panelId}
                            onClick={() => {
                                if (blockId) expansion?.set(blockId, !open)
                                setManualOpen(!open)
                            }}
                            className="flex w-full cursor-pointer select-none items-center gap-1.5 px-3.5 py-2.5 text-left text-xs font-medium text-[var(--app-hint)] transition-colors hover:text-[var(--app-fg)]"
                        >
                            <DisclosureChevron open={open} className="h-3 w-3" />
                            <span>{t('native.reasoning')}</span>
                            {active && <span aria-hidden="true" className="ml-1 inline-block h-1.5 w-1.5 rounded-full bg-current animate-pulse motion-reduce:animate-none" />}
                        </button>
                        <DisclosureContent open={open} id={panelId} keepMounted={children != null}>
                            {() => (
                                <ReasoningScroll isOpen={open} isStreaming={active} className="px-3.5 pb-3">
                                    {children ?? <MarkdownRenderer content={body ?? ''} className="aui-reasoning-content" preserveSingleLineBreaks defer />}
                                </ReasoningScroll>
                            )}
                        </DisclosureContent>
                    </div>
                )}
            </div>
        </div>
    )
})

function ReasoningScroll({ children, isOpen, isStreaming, className }: PropsWithChildren<{
    isOpen: boolean
    isStreaming: boolean
    className?: string
}>) {
    const scrollRef = useRef<HTMLDivElement | null>(null)
    const followLatestRef = useRef(true)
    const pointerActiveRef = useRef(false)
    const pointerCleanupRef = useRef<(() => void) | null>(null)
    const followSyncFrameRef = useRef<number | null>(null)
    const chatContext = useOptionalHappyChatContext()
    const onNestedFollowRef = useRef(chatContext?.onNestedScrollFollowChange)
    onNestedFollowRef.current = chatContext?.onNestedScrollFollowChange

    useLayoutEffect(() => {
        if (isOpen && isStreaming) followLatestRef.current = true
    }, [isOpen, isStreaming])

    useEffect(() => {
        if (isOpen || followLatestRef.current) return
        followLatestRef.current = true
        chatContext?.onNestedScrollFollowChange?.(true)
    }, [isOpen, chatContext])

    useLayoutEffect(() => {
        const scroll = scrollRef.current
        if (!scroll || !isOpen || !isStreaming || !followLatestRef.current) return
        scroll.scrollTop = scroll.scrollHeight
    })

    const syncNestedFollow = useCallback(() => {
        const scroll = scrollRef.current
        if (!scroll) return
        const atBottom = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight <= 8
        const followLatest = atBottom && !pointerActiveRef.current
        followLatestRef.current = followLatest
        chatContext?.onNestedScrollFollowChange?.(followLatest)
    }, [chatContext])

    const handleScroll = (event: UIEvent<HTMLDivElement>) => {
        if (consumeCodeWrapScroll(event.currentTarget)) return
        syncNestedFollow()
    }

    const claimNestedScroll = () => {
        chatContext?.onNestedScrollFollowChange?.(false)
    }

    const scheduleNestedFollowSync = () => {
        if (followSyncFrameRef.current !== null) {
            window.cancelAnimationFrame(followSyncFrameRef.current)
        }
        followSyncFrameRef.current = window.requestAnimationFrame(() => {
            followSyncFrameRef.current = null
            syncNestedFollow()
        })
    }

    const claimNestedPointerScroll = () => {
        pointerActiveRef.current = true
        followLatestRef.current = false
        claimNestedScroll()
        pointerCleanupRef.current?.()

        const finish = () => {
            pointerCleanupRef.current?.()
            pointerActiveRef.current = false
            syncNestedFollow()
        }
        const cleanup = () => {
            window.removeEventListener('pointerup', finish)
            window.removeEventListener('pointercancel', finish)
            pointerCleanupRef.current = null
        }
        pointerCleanupRef.current = cleanup
        window.addEventListener('pointerup', finish, { once: true })
        window.addEventListener('pointercancel', finish, { once: true })
    }

    const claimNestedWheelScroll = () => {
        claimNestedScroll()
        scheduleNestedFollowSync()
    }

    const claimNestedKeyboardScroll = (event: KeyboardEvent<HTMLDivElement>) => {
        if (!['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) return
        claimNestedScroll()
        scheduleNestedFollowSync()
    }

    useEffect(() => () => {
        pointerCleanupRef.current?.()
        if (!followLatestRef.current) onNestedFollowRef.current?.(true)
        if (followSyncFrameRef.current !== null) {
            window.cancelAnimationFrame(followSyncFrameRef.current)
        }
    }, [])

    return (
        <div
            ref={scrollRef}
            data-hapi-nested-scroll="true"
            tabIndex={isOpen ? 0 : -1}
            onScroll={handleScroll}
            onPointerDown={claimNestedPointerScroll}
            onWheel={claimNestedWheelScroll}
            onKeyDown={claimNestedKeyboardScroll}
            // Allow wheel/touch scrolling to reach the chat at panel edges.
            className={cn('aui-reasoning-scroll overflow-y-auto', className)}
        >
            {children}
        </div>
    )
}
