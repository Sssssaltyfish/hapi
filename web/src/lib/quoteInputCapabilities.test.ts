import { expect, it } from 'vitest'
import { appendSelectionQuote, resolveQuoteInputCapability } from './quoteInputCapabilities'
import { splitResponseAnnotations } from './responseAnnotations'

it('preserves source and notes for Codex and HAPI-rendered AGY references', () => {
    const selection = { text: 'Selected', annotation: 'Explain this', source: { messageId: 'native-id', startOffset: 0, endOffset: 8 } }
    const codex = appendSelectionQuote('Draft', selection, resolveQuoteInputCapability({ nativeCodex: { threadId: 'thread' } }))
    expect(splitResponseAnnotations(codex)).toEqual({ body: 'Draft', annotations: [selection] })
    const agy = appendSelectionQuote('Draft', selection, resolveQuoteInputCapability({ flavor: 'agy', capabilities: { responseAnnotations: true } }))
    expect(splitResponseAnnotations(agy)).toEqual({ body: 'Draft', annotations: [selection] })
    expect(resolveQuoteInputCapability({ flavor: 'agy' }).format).toBe('plain-text')
    for (const flavor of ['claude', 'future-agent']) {
        expect(appendSelectionQuote('Draft', selection, resolveQuoteInputCapability({ flavor }))).toBe('Draft\n\n> Selected\n\n')
    }
})
