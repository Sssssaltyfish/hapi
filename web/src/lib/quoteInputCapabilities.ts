import { appendBlockquote, appendResponseAnnotation, splitResponseAnnotations, type ResponseAnnotation } from './responseAnnotations'

export type QuoteInputCapability = {
    format: 'codex-response-annotations' | 'hapi-response-annotations' | 'plain-text'
    inputSurface: 'codex-desktop-text' | 'acp-prompt' | 'claude-sdk' | 'pi-rpc' | 'unverified'
}

/**
 * Describes the input HAPI can actually send, rather than every provider UI.
 * A plain-text fallback means no specific selection-reference primitive was
 * verified on that surface; it is not a claim that the provider lacks quoting.
 * Evidence and scope: docs/guide/response-quotes.md.
 */
export type QuoteInputMetadata = { flavor?: string | null; nativeCodex?: unknown; capabilities?: { responseAnnotations?: boolean } | null }

export function resolveQuoteInputCapability(metadata?: QuoteInputMetadata | null): QuoteInputCapability {
    if (metadata?.nativeCodex || metadata?.flavor === 'codex')
        return { format: 'codex-response-annotations', inputSurface: 'codex-desktop-text' }
    switch (metadata?.flavor) {
        case 'cursor':
        case 'grok':
        case 'copilot':
        case 'kimi':
        case 'opencode':
        case 'dsh':
            return { format: 'plain-text', inputSurface: 'acp-prompt' }
        case 'claude':
            return { format: metadata.capabilities?.responseAnnotations ? 'hapi-response-annotations' : 'plain-text', inputSurface: 'claude-sdk' }
        case 'pi':
            return { format: 'plain-text', inputSurface: 'pi-rpc' }
        case 'agy':
            return { format: metadata.capabilities?.responseAnnotations ? 'hapi-response-annotations' : 'plain-text', inputSurface: 'acp-prompt' }
        default:
            return { format: 'plain-text', inputSurface: 'unverified' }
    }
}

export function appendSelectionQuote(draft: string, selection: ResponseAnnotation, capability: QuoteInputCapability): string {
    return capability.format !== 'plain-text'
        ? appendResponseAnnotation(draft, selection)
        : appendBlockquote(draft, selection.text)
}

/** File quotes stay editable in the draft even when the provider only accepts text. */
export function formatQuoteInputText(text: string, format?: QuoteInputCapability['format']): string {
    if (format !== 'plain-text') return text
    const { body, annotations } = splitResponseAnnotations(text)
    return annotations.reduce((message, selection) => (
        appendBlockquote(message, selection.text) + (selection.annotation ?? '')
    ), body)
}
