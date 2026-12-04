import { useEffect, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { useAui, useAuiState } from '@assistant-ui/react'
import { useTranslation } from '@/lib/use-translation'
import { useOptionalHappyChatContext } from './context'
import { responseAnnotationFromRange, type ResponseAnnotation } from '@/lib/responseAnnotations'
import { appendSelectionQuote, resolveQuoteInputCapability } from '@/lib/quoteInputCapabilities'
import { usePlatform } from '@/hooks/usePlatform'
import { subscribeSelectionChange } from '@/lib/selection-events'
import { resourceAnnotationFromRange } from '@/lib/resource-selection'

type QuoteSelection = { annotation: ResponseAnnotation; position?: { left: number; top: number } }

export function SelectedTextQuote({ scope, onSideQuestion }: { scope: RefObject<HTMLElement | null>; onSideQuestion?: (text: string) => void }) {
    const api = useAui()
    const draft = useAuiState(state => state.composer.text)
    const ctx = useOptionalHappyChatContext()
    const { isTouch } = usePlatform()
    const { t } = useTranslation()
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
            const rects = typeof range.getClientRects === 'function' ? Array.from(range.getClientRects()) : []
            const rect = rects.at(-1) ?? (typeof range.getBoundingClientRect === 'function' ? range.getBoundingClientRect() : start.getBoundingClientRect())
            const left = Math.max(8, Math.min(rect.left, window.innerWidth - (onSideQuestion ? 200 : 150)))
            const top = rect.top >= 40 ? rect.top - 34 : Math.min(window.innerHeight - 36, rect.bottom + 6)
            setSelected({ annotation, position: { left, top } })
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
    const actions = <div role="toolbar" aria-label={t('message.quoteSelection')}
        data-hapi-selection-actions="true" style={selected.position}
        className={isTouch ? 'flex shrink-0 select-none items-center gap-1 px-3 py-1' : 'fixed z-50 flex select-none rounded-md bg-[var(--app-bg)] shadow-md'}
        onPointerDown={event => event.preventDefault()} onMouseDown={event => event.preventDefault()}>
        <button type="button" className="rounded-md px-2 py-1 text-xs hover:bg-[var(--app-secondary-bg)]" onClick={() => {
            api.composer().setText(appendSelectionQuote(draft, selected.annotation, resolveQuoteInputCapability(ctx?.metadata)))
            clear()
        }}>{t('message.quoteSelection')}</button>
        {onSideQuestion && <button type="button" className="rounded-md px-2 py-1 text-xs hover:bg-[var(--app-secondary-bg)]"
            onClick={() => { onSideQuestion(selected.annotation.text); clear() }}>/btw</button>}
    </div>
    // This component is mounted immediately after the transcript viewport.
    // The touch action stays outside the selectable content and reserves its
    // own compact row, avoiding a second popup beside the native selection UI.
    return isTouch ? actions : createPortal(actions, document.body)
}
