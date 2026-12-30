import type { Draft } from '@/chat/assistantText'
import { MarkdownRenderer } from '@/components/MarkdownRenderer'
import { CheckIcon, CopyIcon } from '@/components/icons'
import { useCopyToClipboard } from '@/hooks/useCopyToClipboard'
import { useTranslation } from '@/lib/use-translation'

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

export function WritingBlocks({ parts }: { parts: readonly (string | Draft)[] }) {
    return <>{parts.map((part, index) => typeof part === 'string'
        ? part.trim() && <MarkdownRenderer key={index} content={part} inlineMedia inlineVisualizations />
        : <WritingBlock key={index} {...part} />)}</>
}
