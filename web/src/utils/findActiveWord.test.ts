import { describe, expect, it } from 'vitest'
import { findActiveWord } from './findActiveWord'

describe('findActiveWord', () => {
    it('does not let active words span newlines', () => {
        expect(findActiveWord('@foo\nbar', { start: 8, end: 8 }, ['@', '/'])).toBeUndefined()
        expect(findActiveWord('/help\nsome', { start: 10, end: 10 }, ['@', '/'])).toBeUndefined()
        // Cold-review regression: line-2 caret must not pull @ from line 1.
        expect(
            findActiveWord('@abc\ndef', { start: 8, end: 8 }, ['@', '/', '$'])
        ).toBeUndefined()
    })

    it('treats U+FFFC mention atoms as hard boundaries', () => {
        const afterChip = findActiveWord('\uFFFC@pee', { start: 5, end: 5 }, ['@', '/'])
        expect(afterChip).toBeUndefined()

        // Prefix before a chip must not swallow the atom when caret is after it.
        expect(
            findActiveWord('@foo\uFFFCbar', { start: 8, end: 8 }, ['@', '/'])
        ).toBeUndefined()
    })

    it('still finds @ after a space on the same line', () => {
        const hit = findActiveWord('see @peer', { start: 9, end: 9 }, ['@', '/'])
        expect(hit?.activeWord).toBe('@peer')
        expect(hit?.offset).toBe(4)
    })

    it('completes inline references and commands without breaking mention paths or URLs', () => {
        const atEnd = (s: string) => findActiveWord(s, { start: s.length, end: s.length })?.activeWord
        expect(atEnd('打开/art')).toBeUndefined()
        expect(atEnd('参考@docs/notes.md')).toBeUndefined()
        expect(atEnd('also，/usage')).toBeUndefined()
        expect(atEnd('打开 /art')).toBe('/art')
        expect(atEnd('打开　/')).toBe('/')
        expect(atEnd('打开\n/pl')).toBe('/pl')
        expect(atEnd('打开 /中文')).toBeUndefined()
        expect(atEnd('打开 /:')).toBeUndefined()
        expect(atEnd('打开 /：')).toBeUndefined()
        expect(atEnd('打开 /-!')).toBeUndefined()
        expect(atEnd('打开 /art#')).toBeUndefined()
        expect(atEnd('打开 /usr/bin')).toBeUndefined()
        expect(atEnd('/plugin:my-command')).toBe('/plugin:my-command')
        expect(atEnd('参考　@docs/notes.md')).toBe('@docs/notes.md')
        expect(atEnd('/usage next')).toBeUndefined()
        expect(findActiveWord('查 /art然后写', { start: 6, end: 6 })?.word).toBe('/art')
        expect(atEnd('visit https://host/path')).toBeUndefined()
    })

    it('keeps completing @ paths after a period while respecting sentence and command boundaries', () => {
        const atCursor = (text: string) => findActiveWord(text, { start: text.length, end: text.length }, ['@', '/', '$'])
        expect(atCursor('check @./docs/readme.m')?.activeWord).toBe('@./docs/readme.m')
        expect(atCursor('check @docs. Next')).toBeUndefined()
        expect(atCursor('$skill.name')).toBeUndefined()
        expect(atCursor('/help.more')).toBeUndefined()
    })
})
