import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { useAppContext } from '@/lib/app-context'
import { inlineHtmlAssets, withoutSymlinkedAssets } from '@/lib/file-html-preview'
import { useTranslation } from '@/lib/use-translation'
import { usePlatform } from '@/hooks/usePlatform'
import type { ResponseAnnotation } from '@/lib/responseAnnotations'
import { selectionQuotePosition, SelectionQuoteToolbar, type SelectionQuotePosition } from './SelectionQuoteToolbar'

const MAX_ASSET_FILE_BYTES = 4 * 1024 * 1024
const PREVIEW_SANDBOX = 'allow-scripts'
const SELECTION_MESSAGE = 'hapi-html-preview-selection'
const CLEAR_SELECTION_MESSAGE = 'hapi-html-preview-clear-selection'

type PreviewSelection = { text: string; rect: Pick<DOMRect, 'left' | 'top' | 'bottom'> | null }

/** Runs inside our opaque-origin preview, without granting same-origin access. */
export function withPreviewSelectionBridge(html: string, trackPosition: boolean): string {
    return `${html}<script>(function(){
        function sendSelection() {
            const selection = window.getSelection();
            const text = selection && !selection.isCollapsed ? selection.toString() : '';
            let rect = null;
            if (${trackPosition} && text && selection.rangeCount === 1) {
                const rects = selection.getRangeAt(0).getClientRects();
                const last = rects[rects.length - 1];
                if (last) rect = { left: last.left, top: last.top, bottom: last.bottom };
            }
            parent.postMessage({ type: '${SELECTION_MESSAGE}', text, rect }, '*');
        }
        document.addEventListener('selectionchange', sendSelection);
        if (${trackPosition}) {
            document.addEventListener('scroll', sendSelection, true);
            window.addEventListener('resize', sendSelection);
        }
        window.addEventListener('message', function(event) {
            if (event.source === parent && event.data?.type === '${CLEAR_SELECTION_MESSAGE}') window.getSelection()?.removeAllRanges();
        });
    })()</script>`
}

/**
 * Opens the preview in a new tab. The tab itself is an inert about:blank
 * shell (same origin as HAPI, but it runs no code); the page still renders in
 * a sandboxed iframe there, so it never gets HAPI's origin.
 */
export function openHtmlPreviewWindow(srcDoc: string, title: string): void {
    const win = window.open('', '_blank')
    if (!win) return
    win.opener = null
    const doc = win.document
    doc.title = title
    const style = doc.createElement('style')
    style.textContent = 'html,body{margin:0;height:100%}iframe{display:block;width:100%;height:100%;border:0;background:#fff}'
    const frame = doc.createElement('iframe')
    frame.setAttribute('sandbox', PREVIEW_SANDBOX)
    frame.title = title
    frame.srcdoc = srcDoc
    doc.head.append(style)
    doc.body.append(frame)
}

/**
 * Renders a workspace HTML file in a sandboxed iframe. Scripts run, but
 * without `allow-same-origin` the page gets an opaque origin: it cannot read
 * HAPI's storage, cookies or parent window, open popups, or navigate the top page.
 */
export function HtmlFilePreview(props: {
    sessionId: string
    filePath: string
    html: string
    onQuote: (annotation: ResponseAnnotation) => void
    touchQuoteContainer?: RefObject<HTMLElement | null>
}) {
    const { api } = useAppContext()
    const { t } = useTranslation()
    const { isTouch } = usePlatform()
    const [srcDoc, setSrcDoc] = useState<string | null>(null)
    const [selection, setSelection] = useState<{ text: string; position?: SelectionQuotePosition } | null>(null)
    const iframeRef = useRef<HTMLIFrameElement>(null)
    const previewSelection = useRef<PreviewSelection | null>(null)
    const clearSelection = useCallback(() => {
        previewSelection.current = null
        setSelection(null)
    }, [])
    const fileName = props.filePath.split('/').pop() || props.filePath

    useEffect(() => {
        let cancelled = false
        setSrcDoc(null)
        clearSelection()
        const readFile = withoutSymlinkedAssets(
            async (path) => {
                const result = await api.readSessionFile(props.sessionId, path, MAX_ASSET_FILE_BYTES)
                return result.success && result.content ? result.content : null
            },
            async (dir) => {
                const result = await api.listSessionDirectory(props.sessionId, dir || undefined)
                return result.success ? (result.entries ?? []) : null
            },
            props.filePath
        )
        inlineHtmlAssets(props.html, props.filePath, readFile)
            .catch(() => props.html)
            .then((doc) => {
                if (!cancelled) setSrcDoc(doc)
            })
        return () => {
            cancelled = true
        }
    }, [api, props.sessionId, props.filePath, props.html, clearSelection])

    useEffect(() => {
        const updatePosition = () => {
            const frame = iframeRef.current
            const selected = previewSelection.current
            if (!frame || !selected) {
                setSelection(null)
                return
            }
            if (isTouch || !selected.rect) {
                setSelection({ text: selected.text })
                return
            }
            const { left, top, bottom } = selected.rect
            const bounds = frame.getBoundingClientRect()
            if (bottom <= 0 || top >= bounds.height || left >= bounds.width || bounds.top + bottom <= 0 || bounds.top + top >= window.innerHeight) {
                setSelection(null)
                return
            }
            setSelection({ text: selected.text, position: selectionQuotePosition({
                left: bounds.left + Math.max(0, left),
                top: bounds.top + Math.max(0, top),
                bottom: bounds.top + Math.min(bounds.height, bottom),
            }) })
        }
        const receive = (event: MessageEvent) => {
            const frameWindow = iframeRef.current?.contentWindow
            if (!frameWindow || event.source !== frameWindow || event.data?.type !== SELECTION_MESSAGE) return
            if (typeof event.data.text !== 'string') return
            const { text, rect } = event.data
            previewSelection.current = text.trim() ? {
                text,
                rect: rect && Number.isFinite(rect.left) && Number.isFinite(rect.top) && Number.isFinite(rect.bottom) && rect.bottom >= rect.top
                    ? { left: rect.left, top: rect.top, bottom: rect.bottom }
                    : null,
            } : null
            updatePosition()
        }
        window.addEventListener('message', receive)
        if (!isTouch) {
            document.addEventListener('scroll', updatePosition, true)
            window.addEventListener('resize', updatePosition)
        }
        return () => {
            window.removeEventListener('message', receive)
            if (!isTouch) {
                document.removeEventListener('scroll', updatePosition, true)
                window.removeEventListener('resize', updatePosition)
            }
        }
    }, [isTouch])

    if (srcDoc === null) {
        return <div className="text-sm text-[var(--app-hint)]">{t('loading.file')}</div>
    }

    const canFullscreen = typeof document !== 'undefined' && document.fullscreenEnabled
    const buttonClass = 'rounded px-2 py-1 text-xs text-[var(--app-hint)] hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]'
    const selectionToolbar = selection ? <SelectionQuoteToolbar position={selection.position} onQuote={() => {
        props.onQuote({ text: `HTML preview: ${props.filePath}\n\n${selection.text}` })
        clearSelection()
        iframeRef.current?.contentWindow?.postMessage({ type: CLEAR_SELECTION_MESSAGE }, '*')
    }} /> : null

    return (
        <div className="flex flex-col gap-2">
            <div className="flex justify-end gap-1">
                {canFullscreen ? (
                    <button
                        type="button"
                        className={buttonClass}
                        onClick={() => void iframeRef.current?.requestFullscreen().catch(() => undefined)}
                    >
                        {t('file.page.htmlFullscreen')}
                    </button>
                ) : null}
                <button
                    type="button"
                    className={buttonClass}
                    onClick={() => openHtmlPreviewWindow(srcDoc, fileName)}
                >
                    {t('file.page.htmlOpenInNewWindow')}
                </button>
            </div>
            <iframe
                ref={iframeRef}
                title={props.filePath}
                sandbox={PREVIEW_SANDBOX}
                srcDoc={withPreviewSelectionBridge(srcDoc, !isTouch)}
                className="block h-[75dvh] w-full rounded-md border border-[var(--app-border)] bg-white"
            />
            {selectionToolbar && !selection?.position && props.touchQuoteContainer?.current
                ? createPortal(selectionToolbar, props.touchQuoteContainer.current)
                : selectionToolbar}
        </div>
    )
}
