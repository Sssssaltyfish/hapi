import { getDraft, saveDraft } from '@/lib/composer-drafts'
import { appendSelectionQuote, resolveQuoteInputCapability, type QuoteInputMetadata } from '@/lib/quoteInputCapabilities'

/** Minimal xterm surface needed to extract plain text for the composer. */
export type TerminalTextSource = {
    hasSelection: () => boolean
    getSelection: () => string
    getSelectionPosition?: () => { start: { y: number }; end: { y: number } } | undefined
    buffer: {
        active: {
            length: number
            getLine: (index: number) => {
                isWrapped: boolean
                translateToString: (trimRight?: boolean) => string
            } | undefined
        }
    }
}

export type TerminalExcerptKind = 'selection' | 'buffer'

export type TerminalExcerpt = {
    kind: TerminalExcerptKind
    text: string
    startLine?: number
    endLine?: number
}

type BufferLine = {
    isWrapped: boolean
    translateToString: (trimRight?: boolean) => string
}

/**
 * Collapse xterm visual rows into logical lines.
 *
 * When output wraps, continuation rows have `isWrapped`. Inserting a newline
 * between those rows would split paths/commands/JSON. Trailing spaces at a
 * wrap boundary are kept so identifiers are not glued together wrong.
 */
export function extractActiveBufferText(buffer: {
    length: number
    getLine: (index: number) => BufferLine | undefined
}): string {
    const logical: string[] = []
    for (let i = 0; i < buffer.length; i++) {
        const line = buffer.getLine(i)
        if (!line) continue
        const next = buffer.getLine(i + 1)
        const nextContinues = Boolean(next?.isWrapped)
        // Keep trailing spaces when the next visual row continues this line.
        const text = line.translateToString(!nextContinues)
        if (line.isWrapped && logical.length > 0) {
            logical[logical.length - 1] += text
        } else {
            logical.push(text)
        }
    }

    while (logical.length > 0 && logical[logical.length - 1]!.trim().length === 0) {
        logical.pop()
    }
    return logical.join('\n')
}

/** An existing selection never falls back to unrelated buffer content. */
export function extractTerminalExcerpt(terminal: TerminalTextSource): TerminalExcerpt | null {
    if (terminal.hasSelection()) {
        const selection = terminal.getSelection()
        if (!selection.trim()) return null
        const position = terminal.getSelectionPosition?.()
        return { kind: 'selection', text: selection, ...(position ? { startLine: position.start.y + 1, endLine: position.end.y + 1 } : {}) }
    }

    const text = extractActiveBufferText(terminal.buffer.active)
    if (text.trim().length === 0) {
        return null
    }
    return { kind: 'buffer', text }
}

/** Fence longer than any backtick run in the body so terminal Markdown cannot close it. */
export function chooseMarkdownFence(text: string): string {
    const runs = text.match(/`+/gu) ?? []
    let longest = 0
    for (const run of runs) {
        longest = Math.max(longest, run.length)
    }
    return '`'.repeat(Math.max(3, longest + 1))
}

export function formatTerminalExcerpt(excerpt: TerminalExcerpt): string {
    const label = excerpt.kind === 'selection' ? 'Terminal selection' : 'Terminal output'
    const fence = chooseMarkdownFence(excerpt.text)
    return `### ${label}\n\n${fence}text\n${excerpt.text}\n${fence}`
}

export function terminalSelectionAnnotation(excerpt: TerminalExcerpt, source = 'Terminal selection'): { text: string } {
    const location = excerpt.startLine ? ` · buffer rows ${excerpt.startLine}–${excerpt.endLine}` : ''
    return { text: `${source}${location}\n\n${excerpt.text}` }
}

/**
 * Append a terminal excerpt to a session's composer draft.
 *
 * The composer is unmounted on the terminal route, so callers persist here and
 * navigate back to chat; `useComposerDraft` restores the draft on mount.
 */
export function appendTerminalExcerptToComposerDraft(sessionId: string, excerpt: TerminalExcerpt, metadata?: QuoteInputMetadata | null): void {
    if (excerpt.kind === 'selection') {
        saveDraft(sessionId, appendSelectionQuote(getDraft(sessionId), terminalSelectionAnnotation(excerpt), resolveQuoteInputCapability(metadata)))
        return
    }
    const block = formatTerminalExcerpt(excerpt)
    const existing = getDraft(sessionId).replace(/[ \t\r\n]+$/u, '')
    saveDraft(sessionId, existing.length > 0 ? `${existing}\n\n${block}` : block)
}
