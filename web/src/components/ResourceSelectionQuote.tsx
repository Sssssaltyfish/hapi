import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { useAui } from '@assistant-ui/react'
import { useOptionalHappyChatContext } from './AssistantChat/context'
import { type ResponseAnnotation } from '@/lib/responseAnnotations'
import { appendSelectionQuote, resolveQuoteInputCapability } from '@/lib/quoteInputCapabilities'
import { subscribeSelectionChange } from '@/lib/selection-events'
import { resourceAnnotationFromRange } from '@/lib/resource-selection'
import { usePlatform } from '@/hooks/usePlatform'
import { selectionEndRect, selectionQuotePosition, SelectionQuoteToolbar, type SelectionQuotePosition } from './SelectionQuoteToolbar'

function ChatResourceSelection(props: { source: string; children: ReactNode }) {
    const api = useAui()
    const context = useOptionalHappyChatContext()
    const scope = useRef<HTMLDivElement>(null)
    return <>
        <div ref={scope} className="min-w-0" data-hapi-resource-quote="true">{props.children}</div>
        <ResourceSelectionQuote scope={scope} source={props.source} onQuote={annotation => {
            api.composer().setText(appendSelectionQuote(api.composer().getState().text, annotation, resolveQuoteInputCapability(context?.metadata)))
        }} />
    </>
}

/** Tools may also render outside chat, where no composer is mounted. */
export function ChatResourceQuote(props: { source: string; children: ReactNode }) {
    const context = useOptionalHappyChatContext()
    return context && !context.disabled
        ? <ChatResourceSelection {...props} />
        : <>{props.children}</>
}

export function ResourceSelectionQuote({ source, scope, onQuote }: {
    source: string; scope: RefObject<HTMLElement | null>; onQuote: (annotation: ResponseAnnotation) => void
}) {
    const { isTouch } = usePlatform()
    const [selected, setSelected] = useState<{ annotation: ResponseAnnotation; position?: SelectionQuotePosition } | null>(null)
    useEffect(() => {
        const update = () => {
            const root = scope.current
            const selection = window.getSelection()
            if (!root || !selection || selection.isCollapsed || selection.rangeCount !== 1) {
                setSelected(null)
                return
            }
            const range = selection.getRangeAt(0)
            const annotation = resourceAnnotationFromRange(root, range, source)
            if (!annotation) {
                setSelected(null)
                return
            }
            setSelected({ annotation, position: isTouch ? undefined : selectionQuotePosition(selectionEndRect(range, root)) })
        }
        const unsubscribe = subscribeSelectionChange(update)
        if (!isTouch) {
            document.addEventListener('scroll', update, true)
            window.addEventListener('resize', update)
        }
        update()
        return () => {
            unsubscribe()
            if (!isTouch) {
                document.removeEventListener('scroll', update, true)
                window.removeEventListener('resize', update)
            }
        }
    }, [source, scope, isTouch])
    if (!selected) return null
    return <SelectionQuoteToolbar position={selected.position} onQuote={() => {
        onQuote(selected.annotation)
        window.getSelection()?.removeAllRanges()
        setSelected(null)
    }} />
}
