import { useLayoutEffect, useRef, useState } from 'react'
import { getInitialMarkdownPreviewMode, persistMarkdownPreviewMode, type MarkdownPreviewMode } from '@/lib/file-markdown-preview'

type FileDisplayMode = 'diff' | 'file'

type FileView = {
    displayMode: FileDisplayMode
    markdownMode: MarkdownPreviewMode
}

type FilePosition = {
    top: number
    sourceLeft: number
    anchor?: { index: number; tagName: string; offset: number }
}

type SavedFileView = FileView & { position: FilePosition }

const storageKey = 'hapi.fileViews.v1'
const maxFileViews = 100
const scrollKeys = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End', ' ', 'Tab', 'Enter'])

function readStoredFileViews(): Map<string, SavedFileView> {
    try {
        const stored = JSON.parse(sessionStorage.getItem(storageKey) ?? '{}') as Record<string, SavedFileView>
        return new Map(Object.entries(stored).slice(-maxFileViews))
    } catch {
        return new Map()
    }
}

const recentFileViews = readStoredFileViews()

function saveFileView(entryKey: string, view: SavedFileView) {
    recentFileViews.delete(entryKey)
    recentFileViews.set(entryKey, view)
    if (recentFileViews.size > maxFileViews) {
        recentFileViews.delete(recentFileViews.keys().next().value!)
    }

    try {
        sessionStorage.setItem(storageKey, JSON.stringify(Object.fromEntries(recentFileViews)))
    } catch {
        // The active tab can still restore from memory when storage is unavailable.
    }
}

function getSourceScroller(element: HTMLElement) {
    return element.querySelector<HTMLElement>('[data-hapi-file-source-preview] pre')
}

function getMarkdownBlocks(element: HTMLElement) {
    return element.querySelector('.markdown-content > .aui-md')?.children
}

function capturePosition(element: HTMLElement): FilePosition {
    const top = element.scrollTop
    const sourceLeft = getSourceScroller(element)?.scrollLeft ?? 0
    const blocks = top > 0 ? getMarkdownBlocks(element) : undefined
    if (blocks) {
        const viewportTop = element.getBoundingClientRect().top
        const index = Array.from(blocks).findIndex(block => block.getBoundingClientRect().bottom > viewportTop)
        if (index >= 0) {
            const block = blocks[index]
            return { top, sourceLeft, anchor: { index, tagName: block.tagName, offset: block.getBoundingClientRect().top - viewportTop } }
        }
    }
    return { top, sourceLeft }
}

function restorePosition(element: HTMLElement, position: FilePosition) {
    const anchor = position.anchor
    const block = anchor && getMarkdownBlocks(element)?.[anchor.index]
    element.scrollTop = anchor && block?.tagName === anchor.tagName
        ? element.scrollTop + block.getBoundingClientRect().top - element.getBoundingClientRect().top - anchor.offset
        : position.top
    const source = getSourceScroller(element)
    if (source) source.scrollLeft = position.sourceLeft
}

function jumpToSourceLine(element: HTMLElement, lineNumber: number) {
    const source = getSourceScroller(element)
    if (!source) return
    const lines = source.querySelectorAll('.line')
    const line = lines[Math.min(lineNumber - 1, lines.length - 1)]
    const viewportTop = element.getBoundingClientRect().top
    const lineHeight = Number.parseFloat(getComputedStyle(source).lineHeight) || 18
    const lineTop = line
        ? line.getBoundingClientRect().top
        : source.getBoundingClientRect().top + (lineNumber - 1) * lineHeight
    element.scrollTop = Math.max(0, element.scrollTop + lineTop - viewportTop - element.clientHeight / 2)
}

export function useFileViewState(options: {
    entryKey: string
    targetLine?: number
    diffAvailable: boolean
    preferFile: boolean
    contentReady: boolean
}) {
    const { entryKey, targetLine, diffAvailable, preferFile, contentReady } = options
    const [saved] = useState(() => recentFileViews.get(entryKey))
    const [selectedDisplayMode, setSelectedDisplayMode] = useState(saved?.displayMode)
    const [markdownMode, setMarkdownMode] = useState(() => saved?.markdownMode
        ?? (targetLine ? 'source' : getInitialMarkdownPreviewMode()))
    const displayMode = diffAvailable ? selectedDisplayMode ?? (preferFile ? 'file' : 'diff') : 'file'
    const fileScrollRef = useRef<HTMLDivElement>(null)
    const renderedView = useRef<FileView | null>(null)
    const restorationCancelled = useRef(false)

    useLayoutEffect(() => {
        renderedView.current = contentReady ? { displayMode, markdownMode } : null
    }, [contentReady, displayMode, markdownMode])

    useLayoutEffect(() => {
        const element = fileScrollRef.current
        if (!element) return
        const save = () => {
            if (renderedView.current) {
                saveFileView(entryKey, { ...renderedView.current, position: capturePosition(element) })
            }
        }
        window.addEventListener('pagehide', save)
        return () => {
            window.removeEventListener('pagehide', save)
            save()
        }
    }, [entryKey])

    useLayoutEffect(() => {
        const element = fileScrollRef.current
        if (!element || !contentReady || restorationCancelled.current) return
        const position = saved?.displayMode === displayMode && saved.markdownMode === markdownMode ? saved.position : undefined
        const initialLine = !saved && displayMode === 'file' && markdownMode === 'source' ? targetLine : undefined
        if (!position && !initialLine) return

        // Lazy Markdown images and syntax highlighting can change where the
        // visible block sits after the file data has already been rendered.
        const restore = () => {
            if (restorationCancelled.current) return
            if (position) restorePosition(element, position)
            else if (initialLine) jumpToSourceLine(element, initialLine)
        }
        restore()
        const content = element.firstElementChild
        const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(restore)
        observer?.observe(element)
        if (content) observer?.observe(content)

        const stop = () => {
            restorationCancelled.current = true
            observer?.disconnect()
        }
        const onKeyDown = (event: KeyboardEvent) => {
            if (scrollKeys.has(event.key) && !event.defaultPrevented) stop()
        }
        element.addEventListener('wheel', stop, { passive: true })
        element.addEventListener('pointerdown', stop, { passive: true })
        window.addEventListener('keydown', onKeyDown)
        return () => {
            observer?.disconnect()
            element.removeEventListener('wheel', stop)
            element.removeEventListener('pointerdown', stop)
            window.removeEventListener('keydown', onKeyDown)
        }
    }, [contentReady, displayMode, markdownMode, saved, targetLine])

    const setDisplayMode = (mode: FileDisplayMode) => {
        if (mode !== displayMode) restorationCancelled.current = true
        setSelectedDisplayMode(mode)
    }
    const setMarkdownPreviewMode = (mode: MarkdownPreviewMode) => {
        if (mode !== markdownMode) restorationCancelled.current = true
        setMarkdownMode(mode)
        persistMarkdownPreviewMode(mode)
    }

    return { displayMode, markdownMode, fileScrollRef, setDisplayMode, setMarkdownPreviewMode }
}
