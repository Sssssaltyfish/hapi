import type { ResponseAnnotation } from './responseAnnotations'

/** Capture only selected code cells, excluding gutters and diff decoration. */
export function resourceAnnotationFromRange(root: HTMLElement, range: Range, source: string): ResponseAnnotation | null {
    if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null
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
    const text = cells.length ? excerpts.join('\n') : range.toString()
    if (!text.trim()) return null
    const unique = [...new Set(locations)]
    const location = unique.length > 2 ? `${unique[0]} … ${unique.at(-1)}` : unique.join(', ')
    return { text: `${source}${location ? ` · ${location}` : ''}\n\n${text}` }
}
