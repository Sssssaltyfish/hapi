import { MarkdownRenderer } from '@/components/MarkdownRenderer'
import { CheckIcon, CopyIcon } from '@/components/icons'
import { useCopyToClipboard } from '@/hooks/useCopyToClipboard'
import { useTranslation } from '@/lib/use-translation'

type Draft = { body: string; attributes: Record<string, string> }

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

function WritingBlock({ body, attributes }: Draft) {
    const { copy, copied } = useCopyToClipboard()
    const { t } = useTranslation()
    const title = attributes.title || attributes.subject || t(
        attributes.variant === 'chat_message' ? 'writing.message' : attributes.variant === 'email' ? 'writing.email' : 'writing.draft'
    )
    const Icon = copied ? CheckIcon : CopyIcon
    return (
        <section className="my-3 min-w-0 rounded-2xl bg-[var(--app-tool-card-bg)] px-4 pb-4">
            <div className="flex items-center justify-between gap-2 pt-1 text-sm text-[var(--app-hint)]">
                <span className="min-w-0 break-words font-medium">{title}</span>
                <button type="button" className="-mr-2 shrink-0 rounded-full p-2 hover:text-[var(--app-fg)]"
                    aria-label={t(copied ? 'message.copied' : 'message.copy')}
                    data-hapi-share-export-exclude="true" onClick={() => copy(body)}>
                    <Icon className="h-4 w-4" />
                </button>
            </div>
            {attributes.variant === 'email' && attributes.recipient && (
                <div className="mb-2 break-words text-sm text-[var(--app-hint)]">{attributes.recipient}</div>
            )}
            <MarkdownRenderer content={body} preserveSingleLineBreaks />
        </section>
    )
}

export function WritingBlocks({ text }: { text: string }) {
    return <>{splitDrafts(text).map((part, index) => typeof part === 'string'
        ? part.trim() && <MarkdownRenderer key={index} content={part} inlineMedia inlineVisualizations />
        : <WritingBlock key={index} {...part} />)}</>
}
