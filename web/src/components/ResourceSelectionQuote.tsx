import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useAui } from '@assistant-ui/react'
import { useOptionalHappyChatContext } from './AssistantChat/context'
import { type ResponseAnnotation } from '@/lib/responseAnnotations'
import { appendSelectionQuote, resolveQuoteInputCapability } from '@/lib/quoteInputCapabilities'
import { subscribeSelectionChange } from '@/lib/selection-events'
import { resourceAnnotationFromRange } from '@/lib/resource-selection'
import { useTranslation } from '@/lib/use-translation'

function ChatResourceSelection(props: { source: string; children: ReactNode }) {
    const api = useAui()
    const context = useOptionalHappyChatContext()
    return <ResourceSelectionQuote {...props} onQuote={annotation => {
        api.composer().setText(appendSelectionQuote(api.composer().getState().text, annotation, resolveQuoteInputCapability(context?.metadata)))
    }} />
}

/** Tools may also render outside chat, where no composer is mounted. */
export function ChatResourceQuote(props: { source: string; children: ReactNode }) {
    const context = useOptionalHappyChatContext()
    return context && !context.disabled
        ? <ChatResourceSelection {...props} />
        : <>{props.children}</>
}

export function ResourceSelectionQuote({ source, children, onQuote }: {
    source: string; children: ReactNode; onQuote: (annotation: ResponseAnnotation) => void
}) {
    const root = useRef<HTMLDivElement>(null)
    const [selected, setSelected] = useState<ResponseAnnotation | null>(null)
    const { t } = useTranslation()
    useEffect(() => {
        const update = () => {
            const selection = window.getSelection()
            if (!root.current || !selection || selection.isCollapsed || selection.rangeCount !== 1) {
                setSelected(null)
                return
            }
            setSelected(resourceAnnotationFromRange(root.current, selection.getRangeAt(0), source))
        }
        return subscribeSelectionChange(update)
    }, [source])
    return <div ref={root} className="min-w-0" data-hapi-resource-quote="true">
        {children}
        {selected ? <div className="sticky bottom-0 z-20 flex justify-end bg-[var(--app-bg)] p-1" data-hapi-selection-actions="true">
            <button type="button" className="rounded-md border border-[var(--app-border)] px-2 py-1 text-xs"
                onPointerDown={event => event.preventDefault()} onMouseDown={event => event.preventDefault()}
                onClick={() => { onQuote(selected); window.getSelection()?.removeAllRanges(); setSelected(null) }}>
                {t('message.quoteSelection')}
            </button>
        </div> : null}
    </div>
}
