import { useEffect, useState, type RefObject } from 'react'
import { useAui, useAuiState } from '@assistant-ui/react'
import { selectionEndRect, selectionQuotePosition, SelectionQuoteToolbar, type SelectionQuotePosition } from '@/components/SelectionQuoteToolbar'
import { useOptionalHappyChatContext } from './context'
import { responseAnnotationFromRange, type ResponseAnnotation } from '@/lib/responseAnnotations'
import { appendSelectionQuote, resolveQuoteInputCapability } from '@/lib/quoteInputCapabilities'
import { usePlatform } from '@/hooks/usePlatform'
import { subscribeSelectionChange } from '@/lib/selection-events'
import { resourceAnnotationFromRange } from '@/lib/resource-selection'

type QuoteSelection = { annotation: ResponseAnnotation; position?: SelectionQuotePosition }

export function SelectedTextQuote({ scope, onSideQuestion }: { scope: RefObject<HTMLElement | null>; onSideQuestion?: (text: string) => void }) {
    const api = useAui()
    const draft = useAuiState(state => state.composer.text)
    const ctx = useOptionalHappyChatContext()
    const { isTouch } = usePlatform()
    const [selected, setSelected] = useState<QuoteSelection | null>(null)
    useEffect(() => {
        const update = () => {
            const selection = window.getSelection()
            const element = (node: Node | null) => node instanceof Element ? node : node?.parentElement
            const start = element(selection?.anchorNode ?? null)?.closest('[data-hapi-message-role="assistant"]')
            const end = element(selection?.focusNode ?? null)?.closest('[data-hapi-message-role="assistant"]')
            if (element(selection?.anchorNode ?? null)?.closest('[data-hapi-resource-quote]')) {
                setSelected(null)
                return
            }
            if (!selection || selection.isCollapsed || !start || start !== end || !scope.current?.contains(start)
                || selection.rangeCount !== 1) {
                setSelected(null)
                return
            }
            const text = selection.toString().trim()
            if (!text) { setSelected(null); return }
            const range = selection.getRangeAt(0)
            const code = element(range.startContainer)?.closest<HTMLElement>('[data-hapi-code-block]')
            const tool = code?.closest('[data-hapi-source-message-id^="tool-call:"]')
            const annotation = code && tool
                ? resourceAnnotationFromRange(code, range, `Tool output: ${code.dataset.hapiCodeLabel ?? 'code'}`) ?? responseAnnotationFromRange(range, text)
                : responseAnnotationFromRange(range, text)
            // Native touch selection menus have no exposed bounds. Keep our
            // action in the chat/composer boundary instead of guessing where
            // that menu appears or interfering with its default behavior.
            if (isTouch) {
                setSelected({ annotation })
                return
            }
            setSelected({ annotation, position: selectionQuotePosition(selectionEndRect(range, start), Boolean(onSideQuestion)) })
        }
        const unsubscribe = subscribeSelectionChange(update)
        document.addEventListener('scroll', update, true)
        window.addEventListener('resize', update)
        return () => {
            unsubscribe()
            document.removeEventListener('scroll', update, true)
            window.removeEventListener('resize', update)
        }
    }, [scope, isTouch, onSideQuestion])
    if (!selected || ctx?.disabled) return null
    const clear = () => {
        window.getSelection()?.removeAllRanges()
        setSelected(null)
    }
    return <SelectionQuoteToolbar position={selected.position}
        onQuote={() => {
            api.composer().setText(appendSelectionQuote(draft, selected.annotation, resolveQuoteInputCapability(ctx?.metadata)))
            clear()
        }}
        onSideQuestion={onSideQuestion ? () => { onSideQuestion(selected.annotation.text); clear() } : undefined} />
}
