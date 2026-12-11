import type { ResponseAnnotation } from './responseAnnotations'

/** Both ends must be in the same prose body, clear of controls embedded in it. */
export function isProseQuoteRange(range: Range): boolean {
    const node = range.commonAncestorContainer
    const element = node instanceof Element ? node : node.parentElement
    if (!element?.closest('[data-hapi-quote-body]')) return false
    const controls = 'button, [data-hapi-code-header]'
    return !element.closest(controls)
        && !Array.from(element.querySelectorAll(controls)).some(control => range.intersectsNode(control))
}

export function resourceAnnotationFromRange(root: HTMLElement, range: Range, source: string): ResponseAnnotation | null {
    if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null
    if (isProseQuoteRange(range)) {
        const text = range.toString()
        return text.trim() ? { text: `${source}\n\n${text}` } : null
    }
    const cells = Array.from(root.querySelectorAll<HTMLElement>('[data-hapi-resource-text]'))
        .filter(cell => range.intersectsNode(cell))
    const excerpts: string[] = []
    const locations: string[] = []
    for (const cell of cells) {
        const clipped = range.cloneRange()
        if (!cell.contains(range.startContainer)) clipped.setStart(cell, 0)
        if (!cell.contains(range.endContainer)) clipped.setEnd(cell, cell.childNodes.length)
        const text = clipped.toString()
        if (!text) continue
        excerpts.push(text)
        const oldLine = cell.dataset.hapiOldLine
        const newLine = cell.dataset.hapiNewLine
        if (oldLine || newLine) locations.push(`${oldLine ? `old L${oldLine}` : ''}${oldLine && newLine ? ' / ' : ''}${newLine ? `new L${newLine}` : ''}`)
        else if (cell.dataset.hapiLine) locations.push(`L${cell.dataset.hapiLine}`)
        else {
            const before = clipped.cloneRange()
            before.selectNodeContents(cell)
            before.setEnd(clipped.startContainer, clipped.startOffset)
            const start = before.toString().split('\n').length
            locations.push(`L${start}–${start + text.split('\n').length - 1}`)
        }
    }
    const text = excerpts.join('\n')
    if (!text.trim()) return null
    const unique = [...new Set(locations)]
    const location = unique.length > 2 ? `${unique[0]} … ${unique.at(-1)}` : unique.join(', ')
    return { text: `${source}${location ? ` · ${location}` : ''}\n\n${text}` }
}
