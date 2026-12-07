import { createPortal } from 'react-dom'
import { useTranslation } from '@/lib/use-translation'

type SelectionRect = Pick<DOMRect, 'left' | 'top' | 'bottom'>
export type SelectionQuotePosition = { left: number; top: number }

export function selectionQuotePosition(rect: SelectionRect, includeSideQuestion = false): SelectionQuotePosition {
    return {
        left: Math.max(8, Math.min(rect.left, window.innerWidth - (includeSideQuestion ? 200 : 150))),
        top: rect.top >= 40 ? rect.top - 34 : Math.min(window.innerHeight - 36, rect.bottom + 6),
    }
}

export function selectionEndRect(range: Range, fallback: Element): DOMRect {
    const rects = typeof range.getClientRects === 'function' ? Array.from(range.getClientRects()) : []
    return rects.at(-1) ?? (typeof range.getBoundingClientRect === 'function'
        ? range.getBoundingClientRect()
        : fallback.getBoundingClientRect())
}

export function SelectionQuoteToolbar({ position, onQuote, onSideQuestion }: {
    position?: SelectionQuotePosition
    onQuote: () => void
    onSideQuestion?: () => void
}) {
    const { t } = useTranslation()
    const buttonClass = 'rounded-md px-2 py-1 text-xs hover:bg-[var(--app-secondary-bg)]'
    const actions = <div role="toolbar" aria-label={t('message.quoteSelection')}
        data-hapi-selection-actions="true" style={position}
        className={position ? 'fixed z-50 flex select-none rounded-md bg-[var(--app-bg)] shadow-md' : 'flex shrink-0 select-none items-center gap-1 px-3 py-1'}
        onPointerDown={event => event.preventDefault()} onMouseDown={event => event.preventDefault()}>
        <button type="button" className={buttonClass} onClick={onQuote}>{t('message.quoteSelection')}</button>
        {onSideQuestion && <button type="button" className={buttonClass} onClick={onSideQuestion}>/btw</button>}
    </div>
    // A toolbar without a position stays outside the selected content so it
    // can coexist with the native touch selection menu and handles.
    return position ? createPortal(actions, document.body) : actions
}
