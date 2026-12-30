import { splitNotifySummary, stripNotifySummaryFooter, type NotifySummary } from '@hapi/protocol/messages'
import { parseScheduledMessage, type ScheduledMessage } from '@/lib/scheduledMessage'
import { getBrowserCompletionTitle } from './browserCompletion'

export type Draft = { body: string; attributes: Record<string, string> }

// Only standalone fences in assistant prose are drafts. Code examples can
// contain either a whole directive or a line that looks like its terminator.
function splitDrafts(text: string): (string | Draft)[] {
    const parts: (string | Draft)[] = []
    let attributes: Draft['attributes'] | undefined
    let start = 0
    let code = ''
    for (const match of text.matchAll(/^ {0,3}(`{3,}|~{3,}|:::)(.*)$/gm)) {
        const [, marker, tail] = match
        if (code) {
            if (marker.startsWith(code) && !tail.trim()) code = ''
            continue
        }
        if (marker !== ':::') {
            if (marker[0] !== '`' || !tail.includes('`')) code = marker
            continue
        }
        if (!attributes) {
            const header = /^writing\{(.*)\}\s*$/.exec(tail)
            if (!header) continue
            const values = Object.fromEntries(Array.from(header[1].matchAll(/(?:^|\s)([\w-]+)="((?:\\.|[^"\\])*)"/g),
                ([, name, value]) => [name, value.replace(/\\(["\\])/g, '$1')]))
            if (!values.variant) continue
            if (match.index > start) parts.push(text.slice(start, match.index))
            attributes = values
            start = match.index + match[0].length
        } else if (!tail.trim()) {
            parts.push({ body: text.slice(start, match.index).replace(/^\r?\n|\r?\n$/g, ''), attributes })
            attributes = undefined
            start = match.index + match[0].length
        }
    }
    // Render an in-progress draft in place as the assistant streams it.
    if (attributes) parts.push({ body: text.slice(start).replace(/^\r?\n/, ''), attributes })
    else if (start < text.length) parts.push(text.slice(start))
    return parts
}

export type AssistantTextPresentation = {
    browserTitle?: string
    scheduled?: ScheduledMessage
    summary?: NotifySummary
    /** The visible prose is a prefix of the original text. Keep only the cut point. */
    visibleEnd?: number
    writing?: readonly (string | Draft)[]
    streamingWriting?: readonly (string | Draft)[]
}

export function parseAssistantText(text: string): AssistantTextPresentation {
    const browserTitle = getBrowserCompletionTitle(text)
    if (browserTitle) return { browserTitle }
    const scheduled = parseScheduledMessage(text)
    if (scheduled) return { scheduled }

    const result: AssistantTextPresentation = {}
    let visible = text
    if (text.includes('AGENT_NOTIFY_SUMMARY ')) {
        const display = splitNotifySummary(text)
        // Malformed standalone footers are hidden too, unlike quoted examples.
        visible = display?.visibleText ?? stripNotifySummaryFooter(text)
        if (visible !== text) result.visibleEnd = visible.length
        if (display) result.summary = display.summary
    }
    if (visible.includes(':::writing')) result.writing = splitDrafts(visible)
    // While running, the summary line is still part of the raw Markdown.
    if (visible !== text && text.includes(':::writing')) result.streamingWriting = splitDrafts(text)
    return result
}

type TextSource = { text: string; assistantText?: AssistantTextPresentation }

// Grouping, timeline projection and copying share the reconciled block. A new
// stream snapshot replaces its presentation, even if the same object is reused.
const presentations = new WeakMap<TextSource, { text: string; value: AssistantTextPresentation }>()

export function getAssistantTextPresentation(source: TextSource): AssistantTextPresentation {
    if (source.assistantText) return source.assistantText
    const cached = presentations.get(source)
    if (cached?.text === source.text) return cached.value
    const value = parseAssistantText(source.text)
    presentations.set(source, { text: source.text, value })
    return value
}

// Grouping visits the entire window, including prose that may never be displayed.
export function getBlockBrowserTitle(block: TextSource): string | undefined {
    return block.text.startsWith('::browser-complete{') ? getAssistantTextPresentation(block).browserTitle : undefined
}
