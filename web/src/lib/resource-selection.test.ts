import { describe, expect, it } from 'vitest'
import { resourceAnnotationFromRange } from './resource-selection'

describe('resource selections', () => {
    it('quotes the exact selected code characters and the original file lines without gutters', () => {
        const root = document.createElement('div')
        root.innerHTML = '<span>41</span><span data-hapi-resource-text data-hapi-line="41">first line</span><span>42</span><span data-hapi-resource-text data-hapi-line="42">second line</span>'
        const cells = root.querySelectorAll('[data-hapi-resource-text]')
        const range = document.createRange()
        range.setStart(cells[0]!.firstChild!, 6)
        range.setEnd(cells[1]!.firstChild!, 6)
        expect(resourceAnnotationFromRange(root, range, 'File: src/main.ts')).toEqual({
            text: 'File: src/main.ts · L41, L42\n\nline\nsecond',
        })
    })

    it('identifies removed and added diff sides separately', () => {
        const root = document.createElement('div')
        root.innerHTML = '<span data-hapi-resource-text data-hapi-old-line="7">removed</span><span data-hapi-resource-text data-hapi-new-line="9">added</span>'
        const range = document.createRange()
        range.selectNodeContents(root)
        expect(resourceAnnotationFromRange(root, range, 'Diff: file.ts')).toEqual({
            text: 'Diff: file.ts · old L7, new L9\n\nremoved\nadded',
        })
    })

    it('rejects a selection crossing into another source', () => {
        const container = document.createElement('div')
        container.innerHTML = '<div>one</div><div>two</div>'
        const range = document.createRange()
        range.setStart(container.firstChild!.firstChild!, 0)
        range.setEnd(container.lastChild!.firstChild!, 3)
        expect(resourceAnnotationFromRange(container.firstChild as HTMLElement, range, 'File: one')).toBeNull()
    })
})
