import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useImperativeHandle, type PropsWithChildren, type Ref, type ReactNode, type RefObject } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'

const searchTargetTestState = vi.hoisted(() => ({
    extras: undefined as unknown,
    ensureRow: vi.fn(async (_alias: string) => false),
    renderMessages: (() => null) as () => ReactNode
}))

vi.mock('@/hooks/queries/useMachines', () => ({
    useMachines: () => ({ machines: [] })
}))

vi.mock('@assistant-ui/react', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@assistant-ui/react')>()
    return {
        ...actual,
        useAuiState: (selector: (state: unknown) => unknown) => selector({
            thread: { extras: searchTargetTestState.extras },
            composer: { text: '' }
        }),
        unstable_useThreadMessageIds: () => ['target-message'],
        ThreadPrimitive: {
            ...actual.ThreadPrimitive,
            Root: ({ children, className }: PropsWithChildren<{ className?: string }>) => (
                <div className={className}>{children}</div>
            ),
            Viewport: ({ children }: PropsWithChildren) => children,
            Messages: () => searchTargetTestState.renderMessages(),
            Unstable_MessageById: () => searchTargetTestState.renderMessages()
        }
    }
})

// These tests isolate input intent and fetch/navigation coordination. The real
// measured adapter and payload geometry are covered in VirtualThreadMessages.test.
vi.mock('@/components/AssistantChat/VirtualThreadMessages', async importOriginal => {
    const actual = await importOriginal<typeof import('@/components/AssistantChat/VirtualThreadMessages')>()
    return {
        ...actual,
        VirtualThreadMessages: (props: { ref: Ref<import('@/components/AssistantChat/VirtualThreadMessages').VirtualThreadHandle>; viewport: RefObject<HTMLDivElement | null> }) => {
            useImperativeHandle(props.ref, () => ({
                scrollToEnd: (behavior = 'auto') => {
                    const viewport = props.viewport.current
                    const content = viewport?.querySelector<HTMLElement>('.chat-scroll-content')
                    if (behavior === 'smooth' && content?.scrollIntoView) content.scrollIntoView({ block: 'end', behavior })
                    else viewport?.scrollTo({ top: viewport.scrollHeight, behavior })
                },
                ensureRow: searchTargetTestState.ensureRow,
                materializeTurn: async () => () => {},
                materializeSelection: async () => {},
                prepareHistoryEdge: async () => true,
                hydrateLocator: async () => false,
                captureHistoryContentAnchor: () => {},
            }))
            return <div className="happy-thread-messages">{searchTargetTestState.renderMessages()}</div>
        },
    }
})

import { HappyThread } from '@/components/AssistantChat/HappyThread'
import type { ApiClient } from '@/api/client'
import { queryKeys } from '@/lib/query-keys'
import type { Session } from '@/types/api'
import { clearConversationReadingPosition, saveConversationReadingPosition } from '@/lib/conversation-reading-position'
import type { ConversationOutlineItem } from '@/chat/outline'
import type { OlderLoadOutcome } from '@/lib/message-window-store'

const originalScrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo')
const originalScrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
const originalResizeObserver = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver')
let resizeCallbacks: Array<() => void> = []

class TestResizeObserver {
    constructor(callback: ResizeObserverCallback) {
        resizeCallbacks.push(() => callback([], this as unknown as ResizeObserver))
    }

    observe() {}

    disconnect() {}
}

function renderThread(onViewModeChange = vi.fn(), unseenCount = 0, hasNewerMessages = false, outline: {
    item?: ConversationOutlineItem
    locate?: () => Promise<boolean>
    onOpenChange?: (open: boolean) => void
    loadNewer?: (beforeApply?: (version: number) => boolean) => Promise<OlderLoadOutcome>
    loadMore?: (beforeApply?: (version: number) => boolean) => Promise<OlderLoadOutcome>
    prefetch?: (direction: 'older' | 'newer', pages?: number) => Promise<void>
} = {}, onJumpToTail?: () => void) {
    const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } }
    })
    let outlineOpen = Boolean(outline.item)
    let result: ReturnType<typeof render>
    const renderHappyThread = (forceScrollToken: number, messagesVersion = 1) => (
        <QueryClientProvider client={queryClient}>
            <I18nProvider>
                <HappyThread
                    api={{ getHubSettings: vi.fn().mockResolvedValue({ sessionSummaryContract: false, sessionSummaryInChat: false }) } as unknown as ApiClient}
                    session={{ metadata: {} } as Session}
                    sessionId="mobile-scroll-session"
                    metadata={null}
                    disabled={false}
                    onRefresh={vi.fn()}
                    onViewModeChange={onViewModeChange}
                    onJumpToTail={onJumpToTail}
                    isSyncingTail={false}
                    messagesWarning={null}
                    hasMoreMessages={Boolean(outline.loadMore)}
                    hasNewerMessages={hasNewerMessages}
                    isLoadingMoreMessages={false}
                    onLoadMore={outline.loadMore ?? vi.fn().mockResolvedValue({ status: 'exhausted' })}
                    onLoadNewer={outline.loadNewer}
                    onPrefetchHistory={outline.prefetch}
                    onCancelLoadMore={vi.fn()}
                    unseenCount={unseenCount}
                    rawMessagesCount={1}
                    normalizedMessagesCount={1}
                    messagesVersion={messagesVersion}
                    historyVersion={messagesVersion - 1}
                    forceScrollToken={forceScrollToken}
                    outlineOpen={outlineOpen}
                    outlineItems={outline.item ? [outline.item] : []}
                    onLocateOutlineItem={outline.locate}
                    onOutlineOpenChange={open => {
                        outlineOpen = open
                        outline.onOpenChange?.(open)
                        result.rerender(renderHappyThread(forceScrollToken, messagesVersion))
                    }}
                />
            </I18nProvider>
        </QueryClientProvider>
    )
    result = render(renderHappyThread(0))
    const viewport = result.container.querySelector<HTMLElement>('.chat-scroll-y')
    if (!viewport) {
        throw new Error('Chat viewport was not rendered')
    }
    Object.defineProperties(viewport, {
        scrollHeight: { configurable: true, value: 1_232 },
        clientHeight: { configurable: true, value: 530 }
    })
    act(() => {
        vi.advanceTimersByTime(0)
    })
    return {
        ...result,
        viewport,
        onViewModeChange,
        rerenderThread: (forceScrollToken: number) => result.rerender(renderHappyThread(forceScrollToken)),
        rerenderMessages: (version: number) => result.rerender(renderHappyThread(0, version))
    }
}

beforeEach(() => {
    clearConversationReadingPosition('mobile-scroll-session')
    vi.useFakeTimers()
    resizeCallbacks = []
    Object.defineProperty(globalThis, 'ResizeObserver', {
        configurable: true,
        value: TestResizeObserver
    })
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
        configurable: true,
        writable: true,
        value(this: HTMLElement, options: ScrollToOptions | number, y?: number) {
            const requestedTop = typeof options === 'number' ? y ?? 0 : options.top ?? 0
            const maxScrollTop = Math.max(0, this.scrollHeight - this.clientHeight)
            this.scrollTop = Math.min(Math.max(0, requestedTop), maxScrollTop)
        }
    })
})

afterEach(() => {
    cleanup()
    vi.clearAllTimers()
    vi.useRealTimers()
    searchTargetTestState.extras = undefined
    searchTargetTestState.renderMessages = () => null
    if (originalScrollTo) {
        Object.defineProperty(HTMLElement.prototype, 'scrollTo', originalScrollTo)
    } else {
        Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo')
    }
    if (originalScrollIntoView) {
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScrollIntoView)
    } else {
        Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
    }
    if (originalResizeObserver) {
        Object.defineProperty(globalThis, 'ResizeObserver', originalResizeObserver)
    } else {
        Reflect.deleteProperty(globalThis, 'ResizeObserver')
    }
})

function renderSearchThread(options: {
    initialTargetMessageId?: string
    initialTargetMessageQuery?: string
    targetHighlightKind?: 'search' | 'pending-request'
    searchRequestId?: number
    onLoadMessageContext: (messageId: string) => Promise<boolean>
    onInitialTargetConsumed: () => void
    onSearchTargetDismissed?: () => void
    onViewModeChange?: (mode: 'tail' | 'history') => void
    messagesVersion: number
    historyVersion: number
    rawMessagesCount: number
}) {
    const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } }
    })
    const onViewModeChange = options.onViewModeChange ?? (() => {})
    const api = {
        getHubSettings: vi.fn().mockResolvedValue({ sessionSummaryContract: false, sessionSummaryInChat: false }),
        searchSessionContentMatches: vi.fn().mockResolvedValue({
            matches: options.initialTargetMessageId
                ? [{
                    messageId: options.initialTargetMessageId,
                    role: 'user' as const,
                    seq: 1,
                    createdAt: 1,
                    snippet: options.initialTargetMessageQuery ?? ''
                }]
                : [],
            total: options.initialTargetMessageId ? 1 : 0
        })
    } as unknown as ApiClient
    const renderHappyThread = (targetMessageId: string | null = options.initialTargetMessageId ?? null) => (
        <QueryClientProvider client={queryClient}>
            <I18nProvider>
                <HappyThread
                    api={api}
                    session={{ metadata: {} } as Session}
                    sessionId="search-target-session"
                    metadata={null}
                    disabled={false}
                    onRefresh={vi.fn()}
                    onViewModeChange={onViewModeChange}
                    isSyncingTail={false}
                    messagesWarning={null}
                    hasMoreMessages={true}
                    isLoadingMoreMessages={false}
                    onLoadMore={vi.fn().mockResolvedValue({ status: 'exhausted' })}
                    onCancelLoadMore={vi.fn()}
                    unseenCount={0}
                    rawMessagesCount={options.rawMessagesCount}
                    normalizedMessagesCount={options.rawMessagesCount}
                    messagesVersion={options.messagesVersion}
                    historyVersion={options.historyVersion}
                    forceScrollToken={0}
                    outlineOpen={false}
                    outlineItems={[]}
                    onOutlineOpenChange={vi.fn()}
                    initialTargetMessageId={targetMessageId ?? undefined}
                    initialTargetMessageQuery={options.initialTargetMessageQuery}
                    targetHighlightKind={options.targetHighlightKind}
                    searchRequestId={options.searchRequestId}
                    onLoadMessageContext={options.onLoadMessageContext}
                    onInitialTargetConsumed={options.onInitialTargetConsumed}
                    onSearchTargetDismissed={options.onSearchTargetDismissed}
                />
            </I18nProvider>
        </QueryClientProvider>
    )
    return { queryClient, renderHappyThread, onViewModeChange }
}

describe('mobile initial scroll settling', () => {
    it('shows the jump control during continuous upward scrolling and hides it at the bottom', () => {
        const { viewport, queryByRole } = renderThread()
        act(() => { vi.advanceTimersByTime(3_000) })
        viewport.scrollTop = 702
        fireEvent.scroll(viewport)
        expect(queryByRole('button', { name: /scroll to bottom/i })).toBeNull()

        viewport.scrollTop = 600
        fireEvent.scroll(viewport)
        expect(queryByRole('button', { name: /scroll to bottom/i })).not.toBeNull()
        viewport.scrollTop = 400
        fireEvent.scroll(viewport)
        expect(queryByRole('button', { name: /scroll to bottom/i })).not.toBeNull()

        viewport.scrollTop = 702
        fireEvent.scroll(viewport)
        expect(queryByRole('button', { name: /scroll to bottom/i })).toBeNull()
    })

    it('uses the explicit tail transition when a send requests a forced scroll', () => {
        const onViewModeChange = vi.fn()
        const onJumpToTail = vi.fn()
        const { rerenderThread } = renderThread(onViewModeChange, 0, false, {}, onJumpToTail)
        onViewModeChange.mockClear()

        rerenderThread(1)

        expect(onJumpToTail).toHaveBeenCalledTimes(1)
        expect(onViewModeChange).not.toHaveBeenCalledWith('tail')
    })

    it('drops a scheduled older continuation when the reader reverses inside a short viewport', async () => {
        let publish = () => {}
        const loadMore = vi.fn(async (beforeApply?: (version: number) => boolean): Promise<OlderLoadOutcome> => {
            expect(beforeApply?.(1)).toBe(true)
            publish()
            return { kind: 'applied', historyVersion: 1, hasMore: true, addedRenderableCount: 0 }
        })
        const result = renderThread(vi.fn(), 0, false, { loadMore })
        publish = () => result.rerenderMessages(2)
        const { viewport, container } = result
        const sentinel = container.querySelector('.chat-scroll-content > [aria-hidden="true"]')!
        vi.spyOn(sentinel, 'getBoundingClientRect').mockImplementation(() => ({ top: -viewport.scrollTop, bottom: 1 - viewport.scrollTop, height: 1 } as DOMRect))
        await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
        Object.defineProperty(viewport, 'scrollHeight', { configurable: true, value: 700 })
        viewport.scrollTop = 100
        await act(async () => { fireEvent.scroll(viewport) })
        expect(loadMore).toHaveBeenCalledTimes(1)
        viewport.scrollTop = 110
        fireEvent.scroll(viewport)
        await act(async () => { await vi.advanceTimersByTimeAsync(17) })
        expect(loadMore).toHaveBeenCalledTimes(1)
    })

    it.each(['older', 'newer'] as const)('continues %s edge coverage while touch is held without applying a second geometry correction', async (direction) => {
        let height = 1232
        let position = direction === 'older' ? 150 : 702
        let version = 0
        let publish = (_version: number) => {}
        let replace = () => {}
        const load = vi.fn(async (beforeApply?: (version: number) => boolean): Promise<OlderLoadOutcome> => {
            version += 1
            expect(beforeApply?.(version)).toBe(true)
            // The measured list retains this row's position. Source payload
            // replacement must not trigger another scroll adjustment here.
            height += direction === 'older' ? 80 : 0
            replace()
            publish(version + 1)
            return { kind: 'applied', historyVersion: version, hasMore: true, addedRenderableCount: 1 }
        })
        const result = renderThread(vi.fn(), 0, direction === 'newer', direction === 'older' ? { loadMore: load } : { loadNewer: load })
        publish = result.rerenderMessages
        const { viewport, container } = result
        Object.defineProperty(viewport, 'scrollHeight', { configurable: true, get: () => height })
        vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 530, height: 530 } as DOMRect)
        const sentinel = container.querySelector('.chat-scroll-content > [aria-hidden="true"]')!
        vi.spyOn(sentinel, 'getBoundingClientRect').mockImplementation(() => ({ top: -viewport.scrollTop, bottom: 1 - viewport.scrollTop, height: 1 } as DOMRect))
        let row: HTMLButtonElement
        replace = () => {
            container.querySelector('.happy-thread-messages')!.replaceChildren()
            const group = document.createElement('div')
            group.id = `aggregate-${version}`
            row = document.createElement('button')
            row.dataset.hapiScrollAnchor = 'tool:stable-raw-tool'
            vi.spyOn(row, 'getBoundingClientRect').mockImplementation(() => ({ top: position - viewport.scrollTop, bottom: position + 40 - viewport.scrollTop, height: 40 } as DOMRect))
            group.append(row)
            container.querySelector('.happy-thread-messages')!.append(group)
        }
        replace()
        await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
        if (direction === 'newer') {
            viewport.scrollTop = 400
            fireEvent.scroll(viewport)
        }
        fireEvent.touchStart(viewport, { touches: [{ clientY: 100 }] })
        viewport.scrollTop = direction === 'older' ? 100 : 602
        const expectedTop = row!.getBoundingClientRect().top
        await act(async () => { fireEvent.scroll(viewport) })
        expect(load).toHaveBeenCalledTimes(1)
        expect(row!.getBoundingClientRect().top).toBe(expectedTop)
        await act(async () => { await vi.advanceTimersByTimeAsync(17) })
        expect(load).toHaveBeenCalledTimes(2)
        expect(row!.getBoundingClientRect().top).toBe(expectedTop)
        fireEvent.touchEnd(viewport)
    })

    it('looks ahead during fast scrolling before foreground edge loading is needed', () => {
        const prefetch = vi.fn().mockResolvedValue(undefined)
        const loadNewer = vi.fn()
        const { viewport } = renderThread(vi.fn(), 0, true, { prefetch, loadNewer })
        Object.defineProperty(viewport, 'scrollHeight', { configurable: true, value: 5000 })
        act(() => { vi.advanceTimersByTime(2000) })
        viewport.scrollTop = 2400
        fireEvent.scroll(viewport)
        act(() => { vi.advanceTimersByTime(16) })
        viewport.scrollTop = 3000
        fireEvent.scroll(viewport)
        expect(prefetch).toHaveBeenCalledWith('newer', 4)
        expect(loadNewer).not.toHaveBeenCalled()
        expect(viewport.scrollTop).toBe(3000)
    })

    it('loads before a fast touch reaches the edge and keeps prefetching while that load is pending', async () => {
        const prefetch = vi.fn().mockResolvedValue(undefined)
        const loadMore = vi.fn(() => new Promise<OlderLoadOutcome>(() => {}))
        const { viewport, container } = renderThread(vi.fn(), 0, false, { prefetch, loadMore })
        Object.defineProperty(viewport, 'scrollHeight', { configurable: true, value: 5000 })
        const sentinel = container.querySelector('.chat-scroll-content > [aria-hidden="true"]')!
        vi.spyOn(sentinel, 'getBoundingClientRect').mockImplementation(() => ({ top: -viewport.scrollTop, bottom: 1 - viewport.scrollTop, height: 1 } as DOMRect))
        await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
        viewport.scrollTop = 2000
        fireEvent.scroll(viewport)
        fireEvent.touchStart(viewport, { touches: [{ clientY: 100 }] })
        for (const top of [1400, 900, 600]) {
            await act(async () => {
                await vi.advanceTimersByTimeAsync(16)
                viewport.scrollTop = top
                fireEvent.scroll(viewport)
            })
        }
        expect(loadMore).toHaveBeenCalledOnce()
        expect(prefetch.mock.calls.filter(([direction, pages]) => direction === 'older' && pages === 4)).toHaveLength(3)
        expect(viewport.scrollTop).toBe(600)
    })

    it('loads forward on a downward edge gesture while retained head geometry stays intact', async () => {
        let position = 800
        let scrollHeight = 1232
        let apply!: () => void
        let publish = () => {}
        const loadNewer = vi.fn((beforeApply?: (version: number) => boolean) => new Promise<OlderLoadOutcome>(resolve => {
            apply = () => {
                expect(beforeApply?.(1)).toBe(true)
                // Payload eviction leaves a measured placeholder at the head.
                scrollHeight = 1432
                publish()
                resolve({ kind: 'applied', historyVersion: 1, hasMore: true, addedRenderableCount: 5 })
            }
        }))
        const result = renderThread(vi.fn(), 0, true, { loadNewer })
        publish = () => result.rerenderMessages(2)
        const { viewport, container } = result
        Object.defineProperty(viewport, 'scrollHeight', { configurable: true, get: () => scrollHeight })
        vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 530, height: 530 } as DOMRect)
        const anchor = document.createElement('div')
        anchor.id = 'hapi-message-user-text:forward-anchor'
        vi.spyOn(anchor, 'getBoundingClientRect').mockImplementation(() => ({ top: position - viewport.scrollTop, bottom: position + 40 - viewport.scrollTop, height: 40 } as DOMRect))
        container.querySelector('.happy-thread-messages')!.append(anchor)
        act(() => { vi.advanceTimersByTime(2000) })
        viewport.scrollTop = 702
        fireEvent.scroll(viewport)
        const before = anchor.getBoundingClientRect().top
        await act(async () => { fireEvent.wheel(viewport, { deltaY: 200 }) })
        expect(loadNewer).toHaveBeenCalledTimes(1)
        await act(async () => { apply() })
        expect(anchor.getBoundingClientRect().top).toBe(before)
        expect(viewport.scrollTop).toBe(702)
    })

    it('keeps navigation loading through delayed DOM mounting and reveals a page-end prompt after the composer returns', async () => {
        let height = 500
        const item: ConversationOutlineItem = { id: 'outline:user-text:native:page-end', targetMessageId: 'user-text:native:page-end', kind: 'user', label: 'Historical page-end prompt', createdAt: 1000 }
        const { container, viewport, onViewModeChange } = renderThread(vi.fn(), 0, true, {
            item, locate: vi.fn(async () => true), onOpenChange: open => { if (!open) height = 200 },
        })
        Object.defineProperties(viewport, {
            scrollHeight: { configurable: true, value: 700 },
            clientHeight: { configurable: true, get: () => height },
        })
        vi.spyOn(viewport, 'getBoundingClientRect').mockImplementation(() => ({ top: 0, bottom: height, height } as DOMRect))
        await act(async () => { vi.advanceTimersByTime(2000) })
        onViewModeChange.mockClear()
        await act(async () => { fireEvent.click(container.querySelector('aside button.group')!) })
        await act(async () => { await vi.advanceTimersByTimeAsync(2500) })
        expect(container.querySelector('aside button[aria-busy="true"]')).not.toBeNull()
        expect(container.querySelector('aside')).not.toBeNull()
        const target = document.createElement('div')
        target.id = 'hapi-message-user-text:native:page-end'
        vi.spyOn(target, 'getBoundingClientRect').mockImplementation(() => ({ top: 650 - viewport.scrollTop, bottom: 690 - viewport.scrollTop, height: 40 } as DOMRect))
        container.querySelector('.happy-thread-messages')!.append(target)
        await act(async () => { await vi.advanceTimersByTimeAsync(150) })
        expect(container.querySelector('aside')).toBeNull()
        expect(container.querySelector('[role="status"].pointer-events-none')).not.toBeNull()
        await act(async () => { await vi.advanceTimersByTimeAsync(100) })
        expect(target.getBoundingClientRect().top).toBeLessThan(height)
        expect(target.getBoundingClientRect().bottom).toBeGreaterThan(0)
        fireEvent.scroll(viewport)
        expect(onViewModeChange).not.toHaveBeenCalledWith('tail')
    })

    it('does not replace an older window with latest when a historical page-end prompt reaches its bottom', () => {
        const { viewport, onViewModeChange, container } = renderThread(vi.fn(), 0, true)
        act(() => { vi.advanceTimersByTime(2000) })
        onViewModeChange.mockClear()
        viewport.scrollTop = 702
        fireEvent.scroll(viewport)
        expect(onViewModeChange).not.toHaveBeenCalledWith('tail')
        expect(onViewModeChange).toHaveBeenCalledWith('history')
        expect(container.querySelector('button[aria-label="Scroll to bottom"]')).not.toBeNull()
        onViewModeChange.mockClear()
        fireEvent.click(container.querySelector('button[aria-label="Scroll to bottom"]')!)
        fireEvent.scroll(viewport)
        expect(onViewModeChange).toHaveBeenCalledWith('tail')
        expect(onViewModeChange).not.toHaveBeenCalledWith('history')
    })

    it('restores a reading anchor after returning from a preview without settling back to the bottom', async () => {
        saveConversationReadingPosition('mobile-scroll-session', {
            anchor: { id: 'restored-message', topOffset: 20 }, scrollTop: 300, atBottom: false,
        })
        const { container, viewport, rerenderMessages, onViewModeChange } = renderThread()
        const message = document.createElement('div')
        message.id = 'restored-message'
        container.querySelector('.happy-thread-messages')!.append(message)
        vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 530 } as DOMRect)
        vi.spyOn(message, 'getBoundingClientRect').mockImplementation(() => ({ top: 450 - viewport.scrollTop, bottom: 510 - viewport.scrollTop } as DOMRect))
        rerenderMessages(2)
        await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
        expect(viewport.scrollTop).toBe(430)
        expect(onViewModeChange).toHaveBeenCalledWith('history')
        expect(container.querySelector('button[aria-label="Scroll to bottom"]')).not.toBeNull()
    })

    it('reopens at the tail when leaving before the last scroll event is delivered', () => {
        const first = renderThread()
        act(() => { vi.advanceTimersByTime(2000) })
        first.viewport.scrollTop = 300
        fireEvent.scroll(first.viewport)
        first.viewport.scrollTop = first.viewport.scrollHeight - first.viewport.clientHeight
        first.unmount()
        const reopened = renderThread()
        act(() => { vi.advanceTimersByTime(2000) })
        expect(reopened.onViewModeChange).toHaveBeenCalledWith('tail')
        expect(reopened.viewport.scrollTop).toBe(reopened.viewport.scrollHeight - reopened.viewport.clientHeight)
    })

    it('checks the final keyboard position before clearing intent at scrollend', () => {
        const { container, viewport } = renderThread()
        const sentinel = container.querySelector('.chat-scroll-content > [aria-hidden="true"]')!
        vi.spyOn(sentinel, 'getBoundingClientRect').mockImplementation(() => ({
            top: -viewport.scrollTop,
            bottom: 1 - viewport.scrollTop
        } as DOMRect))
        fireEvent.keyDown(viewport, { key: 'Home' })
        fireEvent.keyUp(viewport, { key: 'Home' })
        act(() => {
            vi.advanceTimersByTime(1_000)
        })
        viewport.scrollTop = 0
        fireEvent(viewport, new Event('scrollend'))
        act(() => {
            vi.advanceTimersByTime(1_800)
        })
        expect(viewport.scrollTop).toBe(0)
    })

    it.each([false, true])('keeps delayed keyboard intent only until scrollend (ended=%s)', (ended) => {
        const { container, viewport, onViewModeChange } = renderThread()
        const sentinel = container.querySelector('.chat-scroll-content > [aria-hidden="true"]')!
        vi.spyOn(sentinel, 'getBoundingClientRect').mockImplementation(() => ({
            top: -viewport.scrollTop,
            bottom: 1 - viewport.scrollTop
        } as DOMRect))

        fireEvent.keyDown(viewport, { key: 'Home' })
        fireEvent.keyUp(viewport, { key: 'Home' })
        act(() => {
            vi.advanceTimersByTime(1_000)
        })
        if (ended) fireEvent(viewport, new Event('scrollend'))
        viewport.scrollTop = 520
        fireEvent.scroll(viewport)
        act(() => {
            vi.advanceTimersByTime(1_800)
        })

        expect(viewport.scrollTop).toBe(ended ? 702 : 520)
        if (!ended) expect(onViewModeChange).toHaveBeenLastCalledWith('history')
    })

    it('does not snap back after pointer cancellation ends a touch swipe', () => {
        const { viewport, onViewModeChange } = renderThread()
        expect(viewport.scrollTop).toBe(702)

        const pointerDown = new Event('pointerdown', { bubbles: true })
        Object.defineProperties(pointerDown, {
            button: { value: 0 },
            pointerType: { value: 'touch' }
        })
        fireEvent(viewport, pointerDown)
        const pointerCancel = new Event('pointercancel', { bubbles: true })
        Object.defineProperty(pointerCancel, 'pointerType', { value: 'touch' })
        fireEvent(viewport, pointerCancel)

        viewport.scrollTop = 520
        fireEvent.scroll(viewport)
        act(() => {
            vi.advanceTimersByTime(1_800)
        })

        expect(viewport.scrollTop).toBe(520)
        expect(onViewModeChange).toHaveBeenLastCalledWith('history')
    })

    it('keeps settling for non-explicit non-zero layout movement', () => {
        const { viewport, onViewModeChange } = renderThread()

        viewport.scrollTop = 520
        fireEvent.scroll(viewport)
        act(() => {
            vi.advanceTimersByTime(1_800)
        })

        expect(viewport.scrollTop).toBe(702)
        expect(onViewModeChange).not.toHaveBeenCalledWith('history')
    })

    it('does not snap back after a window-captured native scrollbar drag', () => {
        const { viewport, onViewModeChange } = renderThread()
        vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue({
            left: 0,
            top: 0,
            right: 320,
            bottom: 600
        } as DOMRect)

        fireEvent.mouseDown(window, { button: 0, clientX: 319, clientY: 200 })
        viewport.scrollTop = 520
        fireEvent.scroll(viewport)
        fireEvent.mouseUp(window)
        act(() => {
            vi.advanceTimersByTime(1_800)
        })

        expect(viewport.scrollTop).toBe(520)
        expect(onViewModeChange).toHaveBeenLastCalledWith('history')
    })

    it('ignores captured mouse input outside the chat viewport', () => {
        const { viewport, onViewModeChange } = renderThread()
        vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue({
            left: 0,
            top: 0,
            right: 320,
            bottom: 600
        } as DOMRect)

        fireEvent.mouseDown(window, { button: 0, clientX: 400, clientY: 200 })
        viewport.scrollTop = 520
        fireEvent.scroll(viewport)
        fireEvent.mouseUp(window)
        act(() => {
            vi.advanceTimersByTime(1_800)
        })

        expect(viewport.scrollTop).toBe(702)
        expect(onViewModeChange).not.toHaveBeenCalledWith('history')
    })

    it('keeps settling after the runtime resets the viewport to the exact top', () => {
        const { viewport, onViewModeChange } = renderThread()

        viewport.scrollTop = 0
        fireEvent.scroll(viewport)
        act(() => {
            vi.advanceTimersByTime(1_800)
        })

        expect(viewport.scrollTop).toBe(702)
        expect(onViewModeChange).not.toHaveBeenCalledWith('history')
    })
})

describe('cached re-entry first frame', () => {
    function renderCacheReentryThread(initial: {
        isSyncingTail: boolean
        cachedTailFirstFrame?: boolean
        isCatchingUpFromCache?: boolean
    }) {
        const queryClient = new QueryClient({
            defaultOptions: { queries: { retry: false } }
        })
        let props = {
            isSyncingTail: initial.isSyncingTail,
            isCatchingUpFromCache: initial.isCatchingUpFromCache ?? false,
            cachedTailFirstFrame: initial.cachedTailFirstFrame ?? false
        }
        const renderHappyThread = () => (
            <QueryClientProvider client={queryClient}>
                <I18nProvider>
                    <HappyThread
                        api={{ getHubSettings: vi.fn().mockResolvedValue({ sessionSummaryContract: false, sessionSummaryInChat: false }) } as unknown as ApiClient}
                        session={{ metadata: {} } as Session}
                        sessionId="cache-reentry-session"
                        metadata={null}
                        disabled={false}
                        onRefresh={vi.fn()}
                        onViewModeChange={vi.fn()}
                        isSyncingTail={props.isSyncingTail}
                        isCatchingUpFromCache={props.isCatchingUpFromCache}
                        cachedTailFirstFrame={props.cachedTailFirstFrame}
                        messagesWarning={null}
                        hasMoreMessages={false}
                        isLoadingMoreMessages={false}
                        onLoadMore={vi.fn().mockResolvedValue({ status: 'exhausted' })}
                        onCancelLoadMore={vi.fn()}
                        unseenCount={0}
                        rawMessagesCount={1}
                        normalizedMessagesCount={1}
                        messagesVersion={1}
                        historyVersion={0}
                        forceScrollToken={0}
                        outlineOpen={false}
                        outlineItems={[]}
                        onOutlineOpenChange={vi.fn()}
                    />
                </I18nProvider>
            </QueryClientProvider>
        )
        const result = render(renderHappyThread())
        const viewport = result.container.querySelector<HTMLElement>('.chat-scroll-y')
        if (!viewport) {
            throw new Error('Chat viewport was not rendered')
        }
        Object.defineProperties(viewport, {
            scrollHeight: { configurable: true, value: 1_232 },
            clientHeight: { configurable: true, value: 530 }
        })
        act(() => {
            vi.advanceTimersByTime(0)
        })
        return {
            ...result,
            viewport,
            rerenderThread: (next: Partial<typeof props> = {}) => {
                props = { ...props, ...next }
                result.rerender(renderHappyThread())
            }
        }
    }

    it('lands the first frame at the bottom of a hydrated tail window while the sync is still in flight', () => {
        const { viewport } = renderCacheReentryThread({
            // The composed isSyncingTail stays true until the authoritative
            // latest-page fetch settles (~350-450ms network leg) and never
            // flips in this test: the bottom scroll must not depend on it.
            isSyncingTail: true,
            cachedTailFirstFrame: true,
            isCatchingUpFromCache: true
        })

        act(() => {
            vi.advanceTimersByTime(1_800)
        })

        expect(viewport.scrollTop).toBe(viewport.scrollHeight - viewport.clientHeight)
        expect(viewport.scrollTop).toBe(702)
    })

    it('keeps the settle-first gate for windows without the cached-tail signal', () => {
        const { viewport } = renderCacheReentryThread({
            isSyncingTail: true
        })

        act(() => {
            vi.advanceTimersByTime(3_000)
        })

        // Cold window / retained history window: no rows have been committed
        // to the tail yet, so the viewport must stay parked until the sync
        // settles instead of painting an arbitrary position first.
        expect(viewport.scrollTop).toBe(0)
    })

    it('scrolls to the bottom only once the sync settles without the fast path', () => {
        const { viewport, rerenderThread } = renderCacheReentryThread({
            isSyncingTail: true
        })

        act(() => {
            vi.advanceTimersByTime(3_000)
        })
        expect(viewport.scrollTop).toBe(0)

        // The authoritative fetch settles -> the original gate passes and the
        // initial bottom scroll commits.
        rerenderThread({ isSyncingTail: false })
        act(() => {
            vi.advanceTimersByTime(0)
        })
        expect(viewport.scrollTop).toBe(702)
    })
})

describe('explicit tail scrolling', () => {
    it('renders the unread count inside the compact bottom control', () => {
        const { container } = renderThread(vi.fn(), 7)
        const button = container.querySelector<HTMLButtonElement>('button[aria-label*="7"]')

        expect(button).not.toBeNull()
        expect(button).toHaveClass('rounded-full', 'h-6', 'w-6')
        expect(button).toHaveClass('bg-[var(--app-button)]', 'text-[var(--app-button-text)]')
        expect(button?.querySelector('span')).toHaveClass('translate-y-px')
        expect(button?.textContent).toContain('7')
    })

    it('uses the same smooth end-alignment scroll as outline navigation', () => {
        const scrollIntoView = vi.fn()
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
            configurable: true,
            writable: true,
            value: scrollIntoView
        })
        const { rerenderThread } = renderThread()

        rerenderThread(1)

        expect(scrollIntoView).toHaveBeenCalledWith({ block: 'end', behavior: 'smooth' })
    })

    it('retargets the smooth tail jump when content grows during the animation', () => {
        const scrollIntoView = vi.fn()
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
            configurable: true,
            writable: true,
            value: scrollIntoView
        })
        const { rerenderThread } = renderThread()

        rerenderThread(1)
        expect(scrollIntoView).toHaveBeenCalledTimes(1)

        act(() => {
            resizeCallbacks.at(-1)?.()
        })

        expect(scrollIntoView).toHaveBeenCalledTimes(2)
        expect(scrollIntoView).toHaveBeenLastCalledWith({ block: 'end', behavior: 'smooth' })
    })

    it('stays in tail mode through smooth-scroll progress and content growth', () => {
        const { viewport, onViewModeChange, rerenderThread } = renderThread()
        act(() => {
            vi.advanceTimersByTime(1_800)
        })

        viewport.scrollTop = 400
        fireEvent.scroll(viewport)
        expect(onViewModeChange).toHaveBeenLastCalledWith('history')

        Object.defineProperty(viewport, 'scrollTo', {
            configurable: true,
            value: vi.fn()
        })
        onViewModeChange.mockClear()
        rerenderThread(1)
        expect(onViewModeChange).toHaveBeenLastCalledWith('tail')

        viewport.scrollTop = 500
        fireEvent.scroll(viewport)
        Object.defineProperty(viewport, 'scrollHeight', { configurable: true, value: 1_400 })
        viewport.scrollTop = 650
        fireEvent.scroll(viewport)

        expect(onViewModeChange).not.toHaveBeenCalledWith('history')

        viewport.scrollTop = 870
        fireEvent.scroll(viewport)
        expect(onViewModeChange).not.toHaveBeenCalledWith('history')
    })
})

describe('width reflow', () => {
    it('keeps the first visible message in place when the chat width changes', () => {
        searchTargetTestState.renderMessages = () => (
            <>
                <div id="hapi-message-session:a">a</div>
                <div id="hapi-message-session:b">b</div>
            </>
        )
        const { viewport, container } = renderThread()
        act(() => {
            vi.advanceTimersByTime(1_800)
        })
        const content = container.querySelector<HTMLElement>('.chat-scroll-content')!
        const first = container.querySelector<HTMLElement>('[id="hapi-message-session:a"]')!
        const second = container.querySelector<HTMLElement>('[id="hapi-message-session:b"]')!
        // Narrow layouts wrap message "a" onto more lines, pushing "b" down.
        let width = 800
        const firstHeight = () => (width === 800 ? 300 : 500)
        const rect = (top: number, height: number) => ({ top, bottom: top + height, height, left: 0, right: width, width, x: 0, y: top, toJSON: () => ({}) }) as DOMRect
        viewport.getBoundingClientRect = () => rect(0, 530)
        content.getBoundingClientRect = () => rect(-viewport.scrollTop, 1_232)
        first.getBoundingClientRect = () => rect(-viewport.scrollTop, firstHeight())
        second.getBoundingClientRect = () => rect(firstHeight() - viewport.scrollTop, 400)

        // Read in history: message "b" sits 50px below the viewport top.
        viewport.scrollTop = 350
        fireEvent.scroll(viewport)
        act(() => {
            vi.advanceTimersByTime(20)
            for (const callback of resizeCallbacks) callback()
        })
        expect(second.getBoundingClientRect().top - viewport.getBoundingClientRect().top).toBe(-50)

        width = 500
        act(() => {
            for (const callback of resizeCallbacks) callback()
        })

        expect(second.getBoundingClientRect().top - viewport.getBoundingClientRect().top).toBe(-50)
        expect(viewport.scrollTop).toBe(550)
    })
})

describe('width reflow inside a long message', () => {
    it('keeps the same relative spot when the anchored message itself shrinks', () => {
        searchTargetTestState.renderMessages = () => (
            <>
                <div id="hapi-message-session:a">a</div>
                <div id="hapi-message-session:b">b</div>
            </>
        )
        const { viewport, container } = renderThread()
        act(() => {
            vi.advanceTimersByTime(1_800)
        })
        const content = container.querySelector<HTMLElement>('.chat-scroll-content')!
        const first = container.querySelector<HTMLElement>('[id="hapi-message-session:a"]')!
        const second = container.querySelector<HTMLElement>('[id="hapi-message-session:b"]')!
        // Closing the panel widens the chat: the long reply "a" shrinks from 1000px to 500px.
        let width = 500
        const firstHeight = () => (width === 500 ? 1_000 : 500)
        const rect = (top: number, height: number) => ({ top, bottom: top + height, height, left: 0, right: width, width, x: 0, y: top, toJSON: () => ({}) }) as DOMRect
        viewport.getBoundingClientRect = () => rect(0, 530)
        content.getBoundingClientRect = () => rect(-viewport.scrollTop, 1_232)
        first.getBoundingClientRect = () => rect(-viewport.scrollTop, firstHeight())
        second.getBoundingClientRect = () => rect(firstHeight() - viewport.scrollTop, 400)

        // 700px into "a" (70% of it).
        viewport.scrollTop = 700
        fireEvent.scroll(viewport)
        act(() => {
            vi.advanceTimersByTime(20)
            for (const callback of resizeCallbacks) callback()
        })

        width = 800
        act(() => {
            for (const callback of resizeCallbacks) callback()
        })

        // Still 70% into "a", not past its end into "b".
        expect(viewport.scrollTop).toBe(350)
        expect(first.getBoundingClientRect().bottom).toBeGreaterThan(0)
    })

    it('keeps the pre-reflow anchor when a drag changes the width again before the scroll frame runs', () => {
        searchTargetTestState.renderMessages = () => (
            <>
                <div id="hapi-message-session:a">a</div>
                <div id="hapi-message-session:b">b</div>
            </>
        )
        const { viewport, container } = renderThread()
        act(() => {
            vi.advanceTimersByTime(1_800)
        })
        const content = container.querySelector<HTMLElement>('.chat-scroll-content')!
        const first = container.querySelector<HTMLElement>('[id="hapi-message-session:a"]')!
        const second = container.querySelector<HTMLElement>('[id="hapi-message-session:b"]')!
        let width = 800
        const heights: Record<number, number> = { 800: 300, 650: 400, 500: 500 }
        const rect = (top: number, height: number) => ({ top, bottom: top + height, height, left: 0, right: width, width, x: 0, y: top, toJSON: () => ({}) }) as DOMRect
        viewport.getBoundingClientRect = () => rect(0, 530)
        content.getBoundingClientRect = () => rect(-viewport.scrollTop, 1_232)
        first.getBoundingClientRect = () => rect(-viewport.scrollTop, heights[width]!)
        second.getBoundingClientRect = () => rect(heights[width]! - viewport.scrollTop, 400)

        viewport.scrollTop = 350
        fireEvent.scroll(viewport)
        act(() => {
            vi.advanceTimersByTime(20)
            for (const callback of resizeCallbacks) callback()
        })

        // First drag step: the observer restores, and its scroll queues a frame.
        width = 650
        act(() => {
            for (const callback of resizeCallbacks) callback()
        })
        fireEvent.scroll(viewport)
        // Second step lands before that frame runs.
        width = 500
        act(() => {
            vi.advanceTimersByTime(20)
            for (const callback of resizeCallbacks) callback()
        })

        expect(second.getBoundingClientRect().top - viewport.getBoundingClientRect().top).toBe(-50)
    })
})

describe('search target loading', () => {
    it('mounts a known virtual row before consuming its validated search target', async () => {
        const onInitialTargetConsumed = vi.fn()
        const onLoadMessageContext = vi.fn().mockResolvedValue(true)
        searchTargetTestState.extras = {
            messagesVersion: 1, historyVersion: 0, resolveRowId: () => 'user-text:historical',
        }
        searchTargetTestState.ensureRow.mockImplementationOnce(async alias => {
            const target = document.createElement('div')
            target.dataset.hapiSourceMessageId = alias
            target.textContent = 'historical match'
            document.querySelector('.happy-thread-messages')!.append(target)
            return true
        })
        const { renderHappyThread } = renderSearchThread({
            initialTargetMessageId: 'historical', onLoadMessageContext, onInitialTargetConsumed,
            messagesVersion: 1, historyVersion: 0, rawMessagesCount: 1,
        })
        render(renderHappyThread())
        await act(async () => { await vi.advanceTimersByTimeAsync(200) })
        expect(onLoadMessageContext).toHaveBeenCalledTimes(1)
        expect(searchTargetTestState.ensureRow).toHaveBeenCalledWith('historical', expect.any(Function))
        expect(onInitialTargetConsumed).toHaveBeenCalledTimes(1)
    })

    it('keeps both navigation arrows active for a single result and re-jumps to it', async () => {
        const onLoadMessageContext = vi.fn().mockResolvedValue(true)
        const onInitialTargetConsumed = vi.fn()
        searchTargetTestState.extras = { messagesVersion: 1, historyVersion: 0 }
        searchTargetTestState.renderMessages = () => (
            <div data-hapi-source-message-id="target-message">target</div>
        )

        const { queryClient, renderHappyThread } = renderSearchThread({
            initialTargetMessageId: 'target-message',
            initialTargetMessageQuery: 'target',
            onLoadMessageContext,
            onInitialTargetConsumed,
            messagesVersion: 1,
            historyVersion: 0,
            rawMessagesCount: 1
        })
        const result = render(renderHappyThread())
        act(() => {
            queryClient.setQueryData(queryKeys.sessionContentSearch('search-target-session', 'target'), {
                matches: [{
                    messageId: 'target-message',
                    role: 'user' as const,
                    seq: 1,
                    createdAt: 1,
                    snippet: 'target'
                }],
                total: 1
            })
            result.rerender(renderHappyThread())
        })

        await act(async () => {
            await Promise.resolve()
            await Promise.resolve()
            await Promise.resolve()
        })
        const previous = result.getByRole('button', { name: 'Previous match' })
        expect(previous).not.toBeDisabled()
        const next = result.getByRole('button', { name: 'Next match' })
        expect(next).not.toBeDisabled()
        expect(onInitialTargetConsumed).toHaveBeenCalledTimes(1)

        fireEvent.click(previous)
        await act(async () => {
            await Promise.resolve()
        })
        expect(onInitialTargetConsumed).toHaveBeenCalledTimes(2)

        fireEvent.click(next)
        await act(async () => {
            await Promise.resolve()
        })
        expect(onInitialTargetConsumed).toHaveBeenCalledTimes(3)
    })

    it('waits for assistant-ui to apply the current message window before anchoring', async () => {
        const onLoadMessageContext = vi.fn().mockResolvedValue(true)
        const onInitialTargetConsumed = vi.fn()
        searchTargetTestState.extras = { messagesVersion: 1, historyVersion: 0 }
        searchTargetTestState.renderMessages = () => (
            <div data-hapi-source-message-id="target-message">stale target</div>
        )

        const options = {
            initialTargetMessageId: 'target-message',
            onLoadMessageContext,
            onInitialTargetConsumed,
            messagesVersion: 2,
            historyVersion: 0,
            rawMessagesCount: 1
        }
        const { renderHappyThread } = renderSearchThread(options)
        const result = render(renderHappyThread())

        expect(result.container.querySelector('[data-testid="search-target-status"]')?.textContent)
            .toContain('Locating message')
        expect(onLoadMessageContext).not.toHaveBeenCalled()
        expect(onInitialTargetConsumed).not.toHaveBeenCalled()

        searchTargetTestState.extras = { messagesVersion: 2, historyVersion: 0 }
        await act(async () => {
            result.rerender(renderHappyThread())
            await Promise.resolve()
            await Promise.resolve()
            await Promise.resolve()
        })

        expect(onLoadMessageContext).toHaveBeenCalledTimes(1)
        expect(onInitialTargetConsumed).toHaveBeenCalledTimes(1)
        expect(result.container.querySelector('[data-testid="search-target-status"]')).not.toBeInTheDocument()
    })

    it('refreshes cached server context before anchoring an already-rendered target', async () => {
        let resolveContext: ((loaded: boolean) => void) | undefined
        const onLoadMessageContext = vi.fn(() => new Promise<boolean>((resolve) => {
            resolveContext = resolve
        }))
        const onInitialTargetConsumed = vi.fn()
        searchTargetTestState.extras = { messagesVersion: 1, historyVersion: 0 }
        searchTargetTestState.renderMessages = () => (
            <div data-hapi-source-message-id="target-message">cached target</div>
        )

        const { renderHappyThread } = renderSearchThread({
            initialTargetMessageId: 'target-message',
            searchRequestId: 7,
            onLoadMessageContext,
            onInitialTargetConsumed,
            messagesVersion: 1,
            historyVersion: 0,
            rawMessagesCount: 1
        })
        render(renderHappyThread())

        await act(async () => {
            await Promise.resolve()
        })

        expect(onLoadMessageContext).toHaveBeenCalledWith('target-message')
        expect(onInitialTargetConsumed).not.toHaveBeenCalled()

        await act(async () => {
            resolveContext?.(true)
            await Promise.resolve()
            await Promise.resolve()
            await Promise.resolve()
        })

        expect(onInitialTargetConsumed).toHaveBeenCalledTimes(1)
    })

    it('uses the transient pending-request highlight for a tool-card target', async () => {
        const onLoadMessageContext = vi.fn().mockResolvedValue(true)
        const onInitialTargetConsumed = vi.fn()
        searchTargetTestState.extras = { messagesVersion: 1, historyVersion: 0 }
        searchTargetTestState.renderMessages = () => (
            <details>
                <summary>Collapsed details</summary>
                <div id="hapi-message-tool-call:call-1" data-hapi-source-message-id="tool-call:call-1">tool card</div>
            </details>
        )

        const { renderHappyThread } = renderSearchThread({
            initialTargetMessageId: 'tool-call:call-1',
            targetHighlightKind: 'pending-request',
            onLoadMessageContext,
            onInitialTargetConsumed,
            messagesVersion: 1,
            historyVersion: 0,
            rawMessagesCount: 1,
        })
        const scrollTo = vi.spyOn(HTMLElement.prototype, 'scrollTo')
        const result = render(renderHappyThread())

        await act(async () => {
            await Promise.resolve()
            await Promise.resolve()
        })

        expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ behavior: 'smooth' }))
        result.rerender(renderHappyThread(null))
        scrollTo.mockClear()
        act(() => {
            for (const callback of resizeCallbacks) callback()
        })
        expect(scrollTo).not.toHaveBeenCalledWith(expect.objectContaining({ behavior: 'instant' }))
        const target = result.container.querySelector<HTMLElement>('[data-hapi-source-message-id="tool-call:call-1"]')
        expect(result.container.querySelector('details')).toHaveProperty('open', true)
        expect(target).toHaveClass('hapi-message-pending-target')
        expect(target).not.toHaveClass('hapi-message-search-target')
        act(() => { vi.advanceTimersByTime(1_800) })
        expect(target).not.toHaveClass('hapi-message-pending-target')
    })

    it('navigates a synthesized pending card without loading transcript context', async () => {
        const onLoadMessageContext = vi.fn().mockResolvedValue(false)
        const onInitialTargetConsumed = vi.fn()
        searchTargetTestState.extras = { messagesVersion: 1, historyVersion: 0 }
        searchTargetTestState.renderMessages = () => (
            <div data-hapi-source-message-id="tool-call:cursor-question">synthesized question</div>
        )

        const { renderHappyThread } = renderSearchThread({
            initialTargetMessageId: 'tool-call:cursor-question',
            targetHighlightKind: 'pending-request',
            onLoadMessageContext,
            onInitialTargetConsumed,
            messagesVersion: 1,
            historyVersion: 0,
            rawMessagesCount: 1,
        })
        const result = render(renderHappyThread())

        await act(async () => {
            await Promise.resolve()
            await Promise.resolve()
        })

        const target = result.container.querySelector<HTMLElement>('[data-hapi-source-message-id="tool-call:cursor-question"]')
        expect(target).toHaveClass('hapi-message-pending-target')
        expect(onLoadMessageContext).not.toHaveBeenCalled()
        expect(onInitialTargetConsumed).toHaveBeenCalledOnce()
    })
    it('clears a fallback card highlight when the search target is dismissed', async () => {
        const onLoadMessageContext = vi.fn().mockResolvedValue(true)
        const onInitialTargetConsumed = vi.fn()
        searchTargetTestState.extras = { messagesVersion: 1, historyVersion: 0 }
        searchTargetTestState.renderMessages = () => (
            <div data-hapi-source-message-id="target-message">target card</div>
        )

        const options = {
            initialTargetMessageId: 'target-message' as string | undefined,
            onLoadMessageContext,
            onInitialTargetConsumed,
            messagesVersion: 1,
            historyVersion: 0,
            rawMessagesCount: 1,
        }
        const { renderHappyThread } = renderSearchThread(options)
        const result = render(renderHappyThread())

        await act(async () => {
            await Promise.resolve()
        })

        const target = result.container.querySelector<HTMLElement>('[data-hapi-source-message-id="target-message"]')
        expect(target).toHaveClass('hapi-message-search-target')
        expect(onInitialTargetConsumed).toHaveBeenCalledTimes(1)

        options.initialTargetMessageId = undefined
        options.messagesVersion = 2
        searchTargetTestState.extras = { messagesVersion: 2, historyVersion: 0 }
        act(() => {
            result.rerender(renderHappyThread())
        })

        expect(target).not.toHaveClass('hapi-message-search-target')
    })

    it('visibly highlights a markdown match spanning rendered text nodes', async () => {
        const onLoadMessageContext = vi.fn().mockResolvedValue(true)
        const onInitialTargetConsumed = vi.fn()
        searchTargetTestState.extras = { messagesVersion: 1, historyVersion: 0 }
        searchTargetTestState.renderMessages = () => (
            <div data-hapi-source-message-id="target-message">
                KV <strong>Cache</strong>
            </div>
        )

        const { renderHappyThread } = renderSearchThread({
            initialTargetMessageId: 'target-message',
            initialTargetMessageQuery: 'KV Cache',
            onLoadMessageContext,
            onInitialTargetConsumed,
            messagesVersion: 1,
            historyVersion: 0,
            rawMessagesCount: 1
        })
        const result = render(renderHappyThread())

        await act(async () => {
            await Promise.resolve()
        })

        const markers = result.container.querySelectorAll<HTMLElement>(
            '[data-hapi-source-search-match="true"]'
        )
        expect(markers.length).toBeGreaterThan(1)
        expect(Array.from(markers).map((marker) => marker.textContent).join(''))
            .toContain('KV Cache')
        expect(result.container.querySelector('strong [data-hapi-source-search-match="true"]'))
            .toBeInTheDocument()
        expect(onInitialTargetConsumed).toHaveBeenCalledTimes(1)
    })

    it('loads context after the runtime catches up when the target is not in the latest window', () => {
        const onLoadMessageContext = vi.fn().mockResolvedValue(true)
        const onInitialTargetConsumed = vi.fn()
        searchTargetTestState.extras = { messagesVersion: 1, historyVersion: 0 }
        searchTargetTestState.renderMessages = () => null

        const options = {
            initialTargetMessageId: 'target-message',
            onLoadMessageContext,
            onInitialTargetConsumed,
            messagesVersion: 2,
            historyVersion: 0,
            rawMessagesCount: 1
        }
        const { renderHappyThread } = renderSearchThread(options)
        const result = render(renderHappyThread())

        expect(onLoadMessageContext).not.toHaveBeenCalled()

        searchTargetTestState.extras = { messagesVersion: 2, historyVersion: 0 }
        act(() => {
            result.rerender(renderHappyThread())
        })

        expect(onLoadMessageContext).toHaveBeenCalledTimes(1)
        expect(onInitialTargetConsumed).not.toHaveBeenCalled()
    })

    it('waits for assistant-ui to render a loaded context instead of requesting it again', async () => {
        let resolveContext: ((loaded: boolean) => void) | undefined
        const onLoadMessageContext = vi.fn(() => new Promise<boolean>((resolve) => {
            resolveContext = resolve
        }))
        const onInitialTargetConsumed = vi.fn()
        searchTargetTestState.extras = { messagesVersion: 1, historyVersion: 0 }
        searchTargetTestState.renderMessages = () => null

        const options = {
            initialTargetMessageId: 'target-message',
            initialTargetMessageQuery: 'cache',
            onLoadMessageContext,
            onInitialTargetConsumed,
            messagesVersion: 1,
            historyVersion: 0,
            rawMessagesCount: 1
        }
        const { renderHappyThread } = renderSearchThread(options)
        const result = render(renderHappyThread())

        expect(onLoadMessageContext).toHaveBeenCalledTimes(1)
        expect(resolveContext).toBeDefined()

        await act(async () => {
            resolveContext?.(true)
            await Promise.resolve()
        })

        result.rerender(renderHappyThread())
        expect(onLoadMessageContext).toHaveBeenCalledTimes(1)
        expect(onInitialTargetConsumed).not.toHaveBeenCalled()

        searchTargetTestState.renderMessages = () => (
            <div data-hapi-source-message-id="target-message">cache hit</div>
        )
        searchTargetTestState.extras = { messagesVersion: 2, historyVersion: 1 }
        options.messagesVersion = 2
        options.historyVersion = 1
        options.rawMessagesCount = 3
        act(() => {
            result.rerender(renderHappyThread())
        })

        expect(onLoadMessageContext).toHaveBeenCalledTimes(1)
        expect(onInitialTargetConsumed).toHaveBeenCalledTimes(1)
        expect(result.container.querySelector('[data-hapi-source-search-match="true"]')).toBeInTheDocument()
    })

    it('does not let a later initial render reset a consumed historical jump to tail', async () => {
        const onLoadMessageContext = vi.fn().mockResolvedValue(true)
        const onInitialTargetConsumed = vi.fn()
        const onViewModeChange = vi.fn<(mode: 'tail' | 'history') => void>()
        searchTargetTestState.extras = { messagesVersion: 1, historyVersion: 0 }
        searchTargetTestState.renderMessages = () => null

        const options = {
            initialTargetMessageId: 'target-message' as string | undefined,
            onLoadMessageContext,
            onInitialTargetConsumed,
            onViewModeChange,
            messagesVersion: 1,
            historyVersion: 0,
            rawMessagesCount: 1
        }
        const { renderHappyThread } = renderSearchThread(options)
        const result = render(renderHappyThread())

        await act(async () => {
            await Promise.resolve()
        })
        searchTargetTestState.renderMessages = () => (
            <div data-hapi-source-message-id="target-message">target</div>
        )
        searchTargetTestState.extras = { messagesVersion: 2, historyVersion: 1 }
        options.messagesVersion = 2
        options.historyVersion = 1
        options.rawMessagesCount = 2
        act(() => {
            result.rerender(renderHappyThread())
        })
        expect(onInitialTargetConsumed).toHaveBeenCalledTimes(1)

        onViewModeChange.mockClear()
        options.initialTargetMessageId = undefined
        options.messagesVersion = 3
        act(() => {
            result.rerender(renderHappyThread())
        })

        expect(onViewModeChange).not.toHaveBeenCalledWith('tail')
    })

    it('retries a transient context rejection without clearing the route target', async () => {
        const onLoadMessageContext = vi.fn()
            .mockResolvedValueOnce(false)
            .mockResolvedValueOnce(true)
        const onInitialTargetConsumed = vi.fn()
        searchTargetTestState.extras = { messagesVersion: 1, historyVersion: 0 }
        searchTargetTestState.renderMessages = () => null

        const options = {
            initialTargetMessageId: 'target-message',
            onLoadMessageContext,
            onInitialTargetConsumed,
            messagesVersion: 1,
            historyVersion: 0,
            rawMessagesCount: 1
        }
        const { renderHappyThread } = renderSearchThread(options)
        const result = render(renderHappyThread())

        await act(async () => {
            await Promise.resolve()
        })
        expect(onLoadMessageContext).toHaveBeenCalledTimes(1)
        expect(onInitialTargetConsumed).not.toHaveBeenCalled()

        act(() => {
            vi.advanceTimersByTime(75)
        })
        await act(async () => {
            await Promise.resolve()
        })
        expect(onLoadMessageContext).toHaveBeenCalledTimes(2)
        expect(onInitialTargetConsumed).not.toHaveBeenCalled()

        searchTargetTestState.renderMessages = () => (
            <div data-hapi-source-message-id="target-message">target</div>
        )
        searchTargetTestState.extras = { messagesVersion: 2, historyVersion: 1 }
        options.messagesVersion = 2
        options.historyVersion = 1
        options.rawMessagesCount = 2
        act(() => {
            result.rerender(renderHappyThread())
        })

        expect(onLoadMessageContext).toHaveBeenCalledTimes(2)
        expect(onInitialTargetConsumed).toHaveBeenCalledTimes(1)
    })

    it('dismisses the route target after terminal context-load failure', async () => {
        const onLoadMessageContext = vi.fn().mockResolvedValue(false)
        const onInitialTargetConsumed = vi.fn()
        const onSearchTargetDismissed = vi.fn()
        searchTargetTestState.extras = { messagesVersion: 1, historyVersion: 0 }
        searchTargetTestState.renderMessages = () => null

        const options = {
            initialTargetMessageId: 'target-message',
            onLoadMessageContext,
            onInitialTargetConsumed,
            onSearchTargetDismissed,
            messagesVersion: 1,
            historyVersion: 0,
            rawMessagesCount: 1
        }
        const { renderHappyThread } = renderSearchThread(options)
        render(renderHappyThread())

        await act(async () => {
            await Promise.resolve()
        })
        expect(onLoadMessageContext).toHaveBeenCalledTimes(1)

        for (let attempt = 0; attempt < 3; attempt += 1) {
            act(() => {
                vi.advanceTimersByTime(75)
            })
            await act(async () => {
                await Promise.resolve()
            })
        }

        expect(onLoadMessageContext).toHaveBeenCalledTimes(4)
        expect(onSearchTargetDismissed).toHaveBeenCalledTimes(1)
        expect(onInitialTargetConsumed).not.toHaveBeenCalled()
    })

    it('resets a consumed target so the same result can be opened again', async () => {
        const onLoadMessageContext = vi.fn().mockResolvedValue(true)
        const onInitialTargetConsumed = vi.fn()
        searchTargetTestState.extras = { messagesVersion: 1, historyVersion: 0 }
        searchTargetTestState.renderMessages = () => null

        const options = {
            initialTargetMessageId: 'target-message' as string | undefined,
            searchRequestId: undefined as number | undefined,
            onLoadMessageContext,
            onInitialTargetConsumed,
            messagesVersion: 1,
            historyVersion: 0,
            rawMessagesCount: 1
        }
        const { renderHappyThread } = renderSearchThread(options)
        const result = render(renderHappyThread())

        await act(async () => {
            await Promise.resolve()
        })
        expect(onLoadMessageContext).toHaveBeenCalledTimes(1)

        searchTargetTestState.renderMessages = () => (
            <div data-hapi-source-message-id="target-message">target</div>
        )
        searchTargetTestState.extras = { messagesVersion: 2, historyVersion: 1 }
        options.messagesVersion = 2
        options.historyVersion = 1
        options.rawMessagesCount = 2
        act(() => {
            result.rerender(renderHappyThread())
        })
        expect(onInitialTargetConsumed).toHaveBeenCalledTimes(1)

        options.searchRequestId = 1
        searchTargetTestState.renderMessages = () => null
        searchTargetTestState.extras = { messagesVersion: 3, historyVersion: 2 }
        options.messagesVersion = 3
        options.historyVersion = 2
        act(() => {
            result.rerender(renderHappyThread())
        })

        await act(async () => {
            await Promise.resolve()
        })
        expect(onLoadMessageContext).toHaveBeenCalledTimes(2)
    })
})
describe('tail following survives layout-driven movement', () => {
    it('re-pins to the tail when content grows without a user gesture', () => {
        const { viewport, onViewModeChange } = renderThread()
        act(() => {
            vi.advanceTimersByTime(1_800)
        })
        expect(viewport.scrollTop).toBe(702)

        // Streaming assistant output grows the transcript while the viewport
        // sits still, so distanceFromBottom increases without any scroll input.
        Object.defineProperty(viewport, 'scrollHeight', { configurable: true, value: 1_400 })
        fireEvent.scroll(viewport)
        act(() => {
            vi.advanceTimersByTime(0)
        })

        expect(viewport.scrollTop).toBe(870)
        expect(onViewModeChange).not.toHaveBeenCalledWith('history')
    })

    it('re-pins to the tail when the mobile keyboard shrinks the viewport', () => {
        const { viewport, onViewModeChange } = renderThread()
        act(() => {
            vi.advanceTimersByTime(1_800)
        })
        expect(viewport.scrollTop).toBe(702)

        // Opening the keyboard shortens the visual viewport; the browser
        // reports a scroll without any upward gesture from the user.
        Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 400 })
        fireEvent.scroll(viewport)
        act(() => {
            vi.advanceTimersByTime(0)
        })

        expect(viewport.scrollTop).toBe(832)
        expect(onViewModeChange).not.toHaveBeenCalledWith('history')
    })
})

type SwitchThreadProps = {
    sessionId: string
    isSyncingTail: boolean
    hasMoreMessages: boolean
    rawMessagesCount: number
    messagesVersion: number
    historyVersion: number
    onLoadMore: (onBeforeApply?: (historyVersion: number) => boolean) => Promise<OlderLoadOutcome>
    onViewModeChange: (mode: 'tail' | 'history') => void
    keyBySession?: boolean
}

function createSwitchThreadRenderer(initialProps: SwitchThreadProps) {
    const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } }
    })
    const api = {
        getHubSettings: vi.fn().mockResolvedValue({ sessionSummaryContract: false, sessionSummaryInChat: false })
    } as unknown as ApiClient
    const buildElement = (props: SwitchThreadProps) => (
        <QueryClientProvider client={queryClient}>
            <I18nProvider>
                <HappyThread
                    key={props.keyBySession ? props.sessionId : undefined}
                    api={api}
                    session={{ metadata: {} } as Session}
                    sessionId={props.sessionId}
                    metadata={null}
                    disabled={false}
                    onRefresh={vi.fn()}
                    onViewModeChange={props.onViewModeChange}
                    isSyncingTail={props.isSyncingTail}
                    messagesWarning={null}
                    hasMoreMessages={props.hasMoreMessages}
                    isLoadingMoreMessages={false}
                    onLoadMore={props.onLoadMore}
                    onCancelLoadMore={vi.fn()}
                    unseenCount={0}
                    rawMessagesCount={props.rawMessagesCount}
                    normalizedMessagesCount={props.rawMessagesCount}
                    messagesVersion={props.messagesVersion}
                    historyVersion={props.historyVersion}
                    forceScrollToken={0}
                    outlineOpen={false}
                    outlineItems={[]}
                    onOutlineOpenChange={vi.fn()}
                />
            </I18nProvider>
        </QueryClientProvider>
    )
    const result = render(buildElement(initialProps))
    const viewport = result.container.querySelector<HTMLElement>('.chat-scroll-y')
    const sentinel = result.container.querySelector<HTMLElement>('.chat-scroll-content > [aria-hidden="true"]')
    if (!viewport || !sentinel) {
        throw new Error('Chat viewport or sentinel was not rendered')
    }
    return {
        ...result,
        viewport,
        sentinel,
        rerenderWith: (nextProps: SwitchThreadProps) => result.rerender(buildElement(nextProps))
    }
}

describe('session switch tail anchoring', () => {
    it('fills an uncovered initial tail immediately and keeps tail pinned through prepend and async resize', async () => {
        let resolveLoadMore!: (outcome: OlderLoadOutcome) => void
        let pendingOnBeforeApply: ((historyVersion: number) => boolean) | undefined
        const onLoadMore = vi.fn((onBeforeApply?: (historyVersion: number) => boolean) => {
            pendingOnBeforeApply = onBeforeApply
            return new Promise<OlderLoadOutcome>((resolve) => {
                resolveLoadMore = resolve
            })
        })
        const onViewModeChange = vi.fn()
        searchTargetTestState.extras = { messagesVersion: 1, historyVersion: 0 }

        const props: SwitchThreadProps = {
            sessionId: 'session-uncovered',
            isSyncingTail: false,
            hasMoreMessages: true,
            rawMessagesCount: 20,
            messagesVersion: 1,
            historyVersion: 0,
            onLoadMore,
            onViewModeChange,
            keyBySession: true
        }
        const { viewport, sentinel, rerenderWith, queryByRole } = createSwitchThreadRenderer(props)
        let scrollHeight = 320
        const clientHeight = 530
        Object.defineProperties(viewport, {
            scrollHeight: { configurable: true, get: () => scrollHeight },
            clientHeight: { configurable: true, value: clientHeight }
        })
        vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: clientHeight } as DOMRect)
        vi.spyOn(sentinel, 'getBoundingClientRect').mockImplementation(() => ({
            top: -viewport.scrollTop,
            bottom: 1 - viewport.scrollTop
        } as DOMRect))

        // Trigger initial layout resize once viewport geometry is measured; should start
        // older coverage immediately without waiting 1,800ms.
        act(() => {
            resizeCallbacks.at(-1)?.()
        })
        expect(onLoadMore).toHaveBeenCalledTimes(1)

        await act(async () => {
            expect(pendingOnBeforeApply?.(1)).toBe(true)
            resolveLoadMore({ kind: 'applied', historyVersion: 1, hasMore: true, addedRenderableCount: 20 })
            await Promise.resolve()
        })

        scrollHeight = 2_400
        searchTargetTestState.extras = { messagesVersion: 2, historyVersion: 1 }
        act(() => {
            rerenderWith({ ...props, messagesVersion: 2, historyVersion: 1 })
        })
        expect(viewport.scrollTop).toBe(1_870)

        // Subsequent async height growth in the prepended older messages (markdown/code/images)
        // must keep the viewport pinned to the newest tail.
        scrollHeight = 2_900
        fireEvent.scroll(viewport)
        act(() => {
            resizeCallbacks.at(-1)?.()
            vi.advanceTimersByTime(3_000)
        })

        expect(viewport.scrollTop).toBe(2_370)
        expect(onViewModeChange).not.toHaveBeenCalledWith('history')
        expect(queryByRole('button', { name: /scroll to bottom/i })).toBeNull()
    })

    it('does not trigger coverage loads while pinned at bottom within the 200px preload margin', () => {
        const onLoadMore = vi.fn().mockResolvedValue({ kind: 'stopped', reason: 'exhausted' } satisfies OlderLoadOutcome)
        const onViewModeChange = vi.fn()
        searchTargetTestState.extras = { messagesVersion: 1, historyVersion: 0 }

        const props: SwitchThreadProps = {
            sessionId: 'session-filled-margin',
            isSyncingTail: false,
            hasMoreMessages: true,
            rawMessagesCount: 20,
            messagesVersion: 1,
            historyVersion: 0,
            onLoadMore,
            onViewModeChange,
            keyBySession: true
        }
        const { viewport, sentinel, queryByRole } = createSwitchThreadRenderer(props)
        Object.defineProperties(viewport, {
            scrollHeight: { configurable: true, value: 680 },
            clientHeight: { configurable: true, value: 530 }
        })
        vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 530 } as DOMRect)
        vi.spyOn(sentinel, 'getBoundingClientRect').mockImplementation(() => ({
            top: -viewport.scrollTop,
            bottom: 1 - viewport.scrollTop
        } as DOMRect))

        act(() => {
            viewport.scrollTop = 150
            resizeCallbacks.at(-1)?.()
            vi.advanceTimersByTime(3_000)
        })

        expect(onLoadMore).not.toHaveBeenCalled()
        expect(viewport.scrollTop).toBe(150)
        expect(onViewModeChange).not.toHaveBeenCalledWith('history')
        expect(queryByRole('button', { name: /scroll to bottom/i })).toBeNull()

        fireEvent.wheel(viewport, { deltaY: -100 })
        expect(onLoadMore).toHaveBeenCalledTimes(1)
    })

    it('waits for assistant-ui runtime extras to catch up before arming initial tail settling', () => {
        const onLoadMore = vi.fn().mockResolvedValue({ kind: 'stopped', reason: 'exhausted' } satisfies OlderLoadOutcome)
        const onViewModeChange = vi.fn()
        searchTargetTestState.extras = { messagesVersion: 1, historyVersion: 0 }

        const propsA: SwitchThreadProps = {
            sessionId: 'session-deferred-a',
            isSyncingTail: false,
            hasMoreMessages: false,
            rawMessagesCount: 5,
            messagesVersion: 1,
            historyVersion: 0,
            onLoadMore,
            onViewModeChange
        }
        const { viewport, rerenderWith } = createSwitchThreadRenderer(propsA)
        let scrollHeight = 530
        const clientHeight = 530
        Object.defineProperties(viewport, {
            scrollHeight: { configurable: true, get: () => scrollHeight },
            clientHeight: { configurable: true, value: clientHeight }
        })
        act(() => {
            vi.advanceTimersByTime(2_000)
        })
        expect(viewport.scrollTop).toBe(0)

        // Session switches and messagesVersion increments to 2, while assistant-ui
        // still renders stale DOM (extras.messagesVersion === 1).
        const propsB: SwitchThreadProps = {
            ...propsA,
            sessionId: 'session-deferred-b',
            rawMessagesCount: 20,
            messagesVersion: 2
        }
        act(() => {
            rerenderWith(propsB)
            vi.advanceTimersByTime(2_000)
        })

        // One passive effect later, assistant-ui applies messagesVersion 2 and
        // mounts the taller transcript. Initial settling must now scroll to the bottom.
        scrollHeight = 1_600
        searchTargetTestState.extras = { messagesVersion: 2, historyVersion: 0 }
        act(() => {
            rerenderWith(propsB)
        })
        expect(viewport.scrollTop).toBe(1_070)

        act(() => {
            vi.advanceTimersByTime(2_000)
        })
        expect(viewport.scrollTop).toBe(1_070)
        expect(onViewModeChange).not.toHaveBeenCalledWith('history')
    })

    it('re-pins non-explicit scroll movement during isSyncingTail while preserving explicit upward scrolls', () => {
        const onLoadMore = vi.fn().mockResolvedValue({ kind: 'stopped', reason: 'exhausted' } satisfies OlderLoadOutcome)
        const onViewModeChangeA = vi.fn()
        searchTargetTestState.extras = { messagesVersion: 1, historyVersion: 0 }

        const propsA: SwitchThreadProps = {
            sessionId: 'session-cached-nonexplicit',
            isSyncingTail: true,
            hasMoreMessages: false,
            rawMessagesCount: 20,
            messagesVersion: 1,
            historyVersion: 0,
            onLoadMore,
            onViewModeChange: onViewModeChangeA,
            keyBySession: true
        }
        const first = createSwitchThreadRenderer(propsA)
        Object.defineProperties(first.viewport, {
            scrollHeight: { configurable: true, value: 1_232 },
            clientHeight: { configurable: true, value: 530 }
        })
        first.viewport.scrollTop = 702
        fireEvent.scroll(first.viewport)

        first.viewport.scrollTop = 520
        fireEvent.scroll(first.viewport)
        expect(first.viewport.scrollTop).toBe(702)
        expect(onViewModeChangeA).not.toHaveBeenCalledWith('history')
        expect(first.queryByRole('button', { name: /scroll to bottom/i })).toBeNull()

        cleanup()
        const onViewModeChangeB = vi.fn()
        const propsB: SwitchThreadProps = {
            ...propsA,
            sessionId: 'session-cached-explicit',
            onViewModeChange: onViewModeChangeB
        }
        const second = createSwitchThreadRenderer(propsB)
        Object.defineProperties(second.viewport, {
            scrollHeight: { configurable: true, value: 1_232 },
            clientHeight: { configurable: true, value: 530 }
        })
        vi.spyOn(second.viewport, 'getBoundingClientRect').mockReturnValue({
            left: 0,
            top: 0,
            right: 320,
            bottom: 530
        } as DOMRect)
        second.viewport.scrollTop = 702
        fireEvent.scroll(second.viewport)

        const pointerDown = new Event('pointerdown', { bubbles: true })
        Object.defineProperty(pointerDown, 'button', { value: 0 })
        fireEvent(second.viewport, pointerDown)
        second.viewport.scrollTop = 450
        fireEvent.scroll(second.viewport)
        fireEvent.pointerUp(window)

        expect(second.viewport.scrollTop).toBe(450)
        expect(onViewModeChangeB).toHaveBeenLastCalledWith('history')

        onViewModeChangeB.mockClear()
        searchTargetTestState.extras = { messagesVersion: 2, historyVersion: 0 }
        act(() => {
            second.rerenderWith({
                ...propsB,
                isSyncingTail: false,
                messagesVersion: 2
            })
            vi.advanceTimersByTime(2_000)
        })

        expect(second.viewport.scrollTop).toBe(450)
        expect(onViewModeChangeB).not.toHaveBeenCalledWith('tail')
    })

    it('preserves the bottom edge of the first card when an older prepend merges into and grows it', async () => {
        let resolveLoadMore!: (outcome: OlderLoadOutcome) => void
        let pendingOnBeforeApply: ((historyVersion: number) => boolean) | undefined
        const onLoadMore = vi.fn((onBeforeApply?: (historyVersion: number) => boolean) => {
            pendingOnBeforeApply = onBeforeApply
            return new Promise<OlderLoadOutcome>((resolve) => {
                resolveLoadMore = resolve
            })
        })
        const onViewModeChange = vi.fn()
        searchTargetTestState.extras = { messagesVersion: 1, historyVersion: 0 }
        searchTargetTestState.renderMessages = () => (
            <div id="hapi-message-tool-group:tg-1">merged tools</div>
        )

        const props: SwitchThreadProps = {
            sessionId: 'session-card-growth',
            isSyncingTail: false,
            hasMoreMessages: true,
            rawMessagesCount: 20,
            messagesVersion: 1,
            historyVersion: 0,
            onLoadMore,
            onViewModeChange,
            keyBySession: true
        }
        const { container, viewport, sentinel, rerenderWith } = createSwitchThreadRenderer(props)
        let scrollHeight = 2_000
        const clientHeight = 530
        let cardDocTop = 12
        let cardHeight = 120
        Object.defineProperties(viewport, {
            scrollHeight: { configurable: true, get: () => scrollHeight },
            clientHeight: { configurable: true, value: clientHeight }
        })
        vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue({
            left: 0,
            top: 0,
            right: 320,
            bottom: clientHeight
        } as DOMRect)
        vi.spyOn(sentinel, 'getBoundingClientRect').mockImplementation(() => ({
            top: -viewport.scrollTop,
            bottom: 1 - viewport.scrollTop
        } as DOMRect))
        const card = container.querySelector<HTMLElement>('#hapi-message-tool-group\\:tg-1')!
        vi.spyOn(card, 'getBoundingClientRect').mockImplementation(() => ({
            top: cardDocTop - viewport.scrollTop,
            bottom: cardDocTop + cardHeight - viewport.scrollTop,
            height: cardHeight
        } as DOMRect))

        act(() => {
            vi.advanceTimersByTime(3_000)
        })
        expect(viewport.scrollTop).toBe(1_470)

        fireEvent.pointerDown(viewport, { button: 0, clientX: 200, clientY: 200 })
        viewport.scrollTop = 0
        fireEvent.scroll(viewport)
        fireEvent.pointerUp(window)
        expect(onLoadMore).toHaveBeenCalledTimes(1)

        await act(async () => {
            expect(pendingOnBeforeApply?.(1)).toBe(true)
            resolveLoadMore({ kind: 'applied', historyVersion: 1, hasMore: true, addedRenderableCount: 50 })
            await Promise.resolve()
        })

        // Prepended rows push the first card down by 900px AND merge older tools
        // into the top of the card, growing its height from 120px to 420px.
        scrollHeight = 3_200
        cardDocTop = 912
        cardHeight = 420
        searchTargetTestState.extras = { messagesVersion: 2, historyVersion: 1 }
        act(() => {
            rerenderWith({ ...props, messagesVersion: 2, historyVersion: 1 })
        })

        // Bottom edge was at 132px; after prepending it must stay at 132px
        // (scrollTop = 912 + 420 - 132 = 1200) rather than aligning the new top
        // (scrollTop = 900) and jumping 300px upward.
        expect(viewport.scrollTop).toBe(1_200)
    })

    it('defers automatic coverage loads until runtime extras commit initial tail messages', () => {
        const onLoadMore = vi.fn().mockResolvedValue({ kind: 'stopped', reason: 'exhausted' } satisfies OlderLoadOutcome)
        const onViewModeChange = vi.fn()
        searchTargetTestState.extras = { messagesVersion: 0, historyVersion: 0 }

        const initialProps: SwitchThreadProps = {
            sessionId: 'session-pre-runtime-commit',
            isSyncingTail: true,
            hasMoreMessages: false,
            rawMessagesCount: 0,
            messagesVersion: 0,
            historyVersion: 0,
            onLoadMore,
            onViewModeChange,
            keyBySession: true
        }
        const { viewport, sentinel, rerenderWith } = createSwitchThreadRenderer(initialProps)
        let scrollHeight = 600
        const clientHeight = 600
        Object.defineProperties(viewport, {
            scrollHeight: { configurable: true, get: () => scrollHeight },
            clientHeight: { configurable: true, value: clientHeight }
        })
        vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: clientHeight } as DOMRect)
        vi.spyOn(sentinel, 'getBoundingClientRect').mockImplementation(() => ({
            top: -viewport.scrollTop,
            bottom: 1 - viewport.scrollTop
        } as DOMRect))

        // Tail sync finishes with 20 messages (messagesVersion = 1), while
        // assistant-ui still renders stale empty DOM (extras.messagesVersion = 0).
        const loadedProps: SwitchThreadProps = {
            ...initialProps,
            isSyncingTail: false,
            hasMoreMessages: true,
            rawMessagesCount: 20,
            messagesVersion: 1
        }
        act(() => {
            rerenderWith(loadedProps)
            resizeCallbacks.at(-1)?.()
            vi.advanceTimersByTime(2_000)
        })
        expect(onLoadMore).not.toHaveBeenCalled()

        // Once runtime extras commit the initial page (overflow = 120px < 200px),
        // HappyThread pins to the bottom and must not trigger a coverage prepend.
        scrollHeight = 720
        searchTargetTestState.extras = { messagesVersion: 1, historyVersion: 0 }
        act(() => {
            rerenderWith(loadedProps)
            resizeCallbacks.at(-1)?.()
            vi.advanceTimersByTime(3_000)
        })
        expect(viewport.scrollTop).toBe(120)
        expect(onLoadMore).not.toHaveBeenCalled()
    })

    it('preserves tail following after an upward wheel on a short exhausted conversation when streaming grows content', () => {
        const onLoadMore = vi.fn().mockResolvedValue({ kind: 'stopped', reason: 'exhausted' } satisfies OlderLoadOutcome)
        const onViewModeChange = vi.fn()
        searchTargetTestState.extras = { messagesVersion: 1, historyVersion: 0 }

        const initialProps: SwitchThreadProps = {
            sessionId: 'session-short-exhausted-wheel',
            isSyncingTail: false,
            hasMoreMessages: false,
            rawMessagesCount: 2,
            messagesVersion: 1,
            historyVersion: 0,
            onLoadMore,
            onViewModeChange,
            keyBySession: true
        }
        const { viewport, sentinel, rerenderWith, queryByRole } = createSwitchThreadRenderer(initialProps)
        let scrollHeight = 300
        const clientHeight = 530
        Object.defineProperties(viewport, {
            scrollHeight: { configurable: true, get: () => scrollHeight },
            clientHeight: { configurable: true, value: clientHeight }
        })
        vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: clientHeight } as DOMRect)
        vi.spyOn(sentinel, 'getBoundingClientRect').mockImplementation(() => ({
            top: -viewport.scrollTop,
            bottom: 1 - viewport.scrollTop
        } as DOMRect))

        act(() => {
            vi.advanceTimersByTime(2_000)
        })

        // Upward wheel on a short, exhausted conversation cannot scroll or load
        // older history; it must not silently break tail-following.
        fireEvent.wheel(viewport, { deltaY: -120 })
        expect(onLoadMore).not.toHaveBeenCalled()
        expect(onViewModeChange).not.toHaveBeenCalledWith('history')

        // Subsequent streaming output grows beyond the viewport; HappyThread must
        // stay pinned to the bottom without rendering a jump-to-bottom button.
        scrollHeight = 1_200
        searchTargetTestState.extras = { messagesVersion: 2, historyVersion: 0 }
        act(() => {
            rerenderWith({
                ...initialProps,
                messagesVersion: 2
            })
            resizeCallbacks.at(-1)?.()
        })

        expect(viewport.scrollTop).toBe(670)
        expect(queryByRole('button', { name: /scroll to bottom/i })).toBeNull()
    })
})

describe('cached re-entry tail-sync indicator', () => {
    function renderCatchUpThread(options: { isCatchingUpFromCache: boolean; rawMessagesCount: number }) {
        const queryClient = new QueryClient({
            defaultOptions: { queries: { retry: false } }
        })
        return render(
            <QueryClientProvider client={queryClient}>
                <I18nProvider>
                    <HappyThread
                        api={{ getHubSettings: vi.fn().mockResolvedValue({ sessionSummaryContract: false, sessionSummaryInChat: false }) } as unknown as ApiClient}
                        session={{ metadata: {} } as Session}
                        sessionId="catch-up-session"
                        metadata={null}
                        disabled={false}
                        onRefresh={vi.fn()}
                        onViewModeChange={vi.fn()}
                        isSyncingTail={options.isCatchingUpFromCache}
                        isCatchingUpFromCache={options.isCatchingUpFromCache}
                        messagesWarning={null}
                        hasMoreMessages={false}
                        isLoadingMoreMessages={false}
                        onLoadMore={vi.fn().mockResolvedValue({ status: 'exhausted' })}
                        onCancelLoadMore={vi.fn()}
                        unseenCount={0}
                        rawMessagesCount={options.rawMessagesCount}
                        normalizedMessagesCount={options.rawMessagesCount}
                        messagesVersion={1}
                        historyVersion={0}
                        forceScrollToken={0}
                        outlineOpen={false}
                        outlineItems={[]}
                        onOutlineOpenChange={vi.fn()}
                    />
                </I18nProvider>
            </QueryClientProvider>
        )
    }

    const queryIndicator = (container: HTMLElement) =>
        container.querySelector<HTMLElement>('[data-testid="tail-sync-status"]')

    it('shows the fetching-latest pill over stale cached rows during re-entry', () => {
        const { container } = renderCatchUpThread({ isCatchingUpFromCache: true, rawMessagesCount: 3 })
        act(() => {
            vi.advanceTimersByTime(0)
        })
        const pill = queryIndicator(container)
        expect(pill).not.toBeNull()
        expect(pill?.getAttribute('role')).toBe('status')
        expect((pill?.textContent ?? '').trim().length).toBeGreaterThan(0)
    })

    it('hides the pill once the catch-up fetch settles', () => {
        const { container } = renderCatchUpThread({ isCatchingUpFromCache: false, rawMessagesCount: 3 })
        act(() => {
            vi.advanceTimersByTime(0)
        })
        expect(queryIndicator(container)).toBeNull()
    })

    it('never shows the pill for an empty window (the skeleton covers it)', () => {
        const { container } = renderCatchUpThread({ isCatchingUpFromCache: true, rawMessagesCount: 0 })
        act(() => {
            vi.advanceTimersByTime(0)
        })
        expect(queryIndicator(container)).toBeNull()
    })
})
