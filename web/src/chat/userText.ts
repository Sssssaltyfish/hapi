import { codexInputDisplayText, splitCodexInputContext } from '@/lib/codexInputContext'
import { nativeQuestionReplyDisplayText, parseNativeQuestionReply } from '@/lib/nativeQuestionReply'
import { parseScheduledMessage } from '@/lib/scheduledMessage'
import { splitTerminalExcerpts } from '@/lib/terminal-composer'

export function projectUserText(raw: string) {
    const replies = parseNativeQuestionReply(raw)
    const scheduled = parseScheduledMessage(raw)
    const context = splitCodexInputContext(raw)
    const displayText = replies ? nativeQuestionReplyDisplayText(replies) : codexInputDisplayText(context)
    return { raw, replies, scheduled, displayText, ...context, ...splitTerminalExcerpts(context.body) }
}

export type UserTextParts = ReturnType<typeof projectUserText>

// Tie the projection to the source object, not an id that can survive edits.
// Keep the exact wire text for resend, translation, branch import and copy.
const parts = new WeakMap<object, UserTextParts>()
export function userTextParts(owner: object, text: string): UserTextParts {
    const previous = parts.get(owner)
    if (previous?.raw === text) return previous
    const next = projectUserText(text)
    parts.set(owner, next)
    return next
}
