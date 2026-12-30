import type { ChatBlock, CliOutputBlock, UsageData } from '@/chat/types'
import { stripAnsiAndControls } from '@/components/assistant-ui/markdown-utils'

const CLI_OPEN_TAG = /<(local-command-[a-z-]+|command-(?:name|message|args))>/i
const CLI_SECTION = new RegExp(CLI_OPEN_TAG.source + String.raw`([\s\S]*?)<\/\1>`, 'gi')
const CLI_OPEN_TAGS = new RegExp(CLI_OPEN_TAG.source, 'gi')

function getMetaSentFrom(meta: unknown): string | null {
    if (!meta || typeof meta !== 'object') return null
    const sentFrom = (meta as { sentFrom?: unknown }).sentFrom
    return typeof sentFrom === 'string' ? sentFrom : null
}

type CliSection = { tag: string | null; text: string }
export type CliOutput = {
    commandName: string | null
    sections: readonly CliSection[]
}

// Reconciled blocks retain their identity. Merging stdout creates a fresh block,
// so no derived data has to be copied, invalidated or serialized on the timeline.
const outputs = new WeakMap<CliOutputBlock, CliOutput>()

function normalizeCliText(text: string): string {
    return stripAnsiAndControls(text).replace(/<br\s*\/?>/gi, '\n')
}

export function getCliOutput(block: CliOutputBlock): CliOutput {
    const cached = outputs.get(block)
    if (cached) return cached

    const { text } = block
    const sections: CliSection[] = []
    let offset = 0
    function appendPlain(end: number) {
        if (end <= offset) return
        const plain = normalizeCliText(text.slice(offset, end)).trimEnd()
        if (plain) sections.push({ tag: null, text: plain })
    }

    for (const match of text.matchAll(CLI_SECTION)) {
        appendPlain(match.index)
        sections.push({ tag: match[1].toLowerCase(), text: normalizeCliText(match[2]) })
        offset = match.index + match[0].length
    }
    if (offset === 0) sections.push({ tag: null, text: normalizeCliText(text) })
    else appendPlain(text.length)

    const name = sections.find(section => section.tag === 'command-name')
    const commandName = name?.text.split('\n').find(line => line.trim())?.trim() ?? null
    const output = { sections, commandName }
    outputs.set(block, output)
    return output
}

// A split can arrive before a closing tag. Only inspect opening tags here,
// leaving section extraction until after reconciliation.
function inspectCliTags(text: string) {
    let hasCommand = false
    for (const match of text.matchAll(CLI_OPEN_TAGS)) {
        const tag = match[1].toLowerCase()
        if (tag === 'local-command-stdout') return { hasCommand, hasStdout: true }
        if (tag === 'command-name') hasCommand = true
    }
    return { hasCommand, hasStdout: false }
}

function canMergeOutput(previous: CliOutputBlock, next: CliOutputBlock): boolean {
    const { hasCommand, hasStdout } = inspectCliTags(previous.text)
    return hasCommand && !hasStdout && inspectCliTags(next.text).hasStdout
}

export function isCliOutputText(text: string, meta: unknown): boolean {
    return getMetaSentFrom(meta) === 'cli' && CLI_OPEN_TAG.test(text)
}

export function createCliOutputBlock(props: {
    id: string
    localId: string | null
    createdAt: number
    invokedAt?: number | null
    usage?: UsageData
    model?: string | null
    text: string
    source: CliOutputBlock['source']
    meta?: unknown
}): CliOutputBlock {
    return {
        kind: 'cli-output',
        id: props.id,
        localId: props.localId,
        createdAt: props.createdAt,
        invokedAt: props.invokedAt,
        usage: props.usage,
        model: props.model,
        text: props.text,
        source: props.source,
        meta: props.meta
    }
}

export function mergeCliOutputBlocks(blocks: ChatBlock[]): ChatBlock[] {
    const merged: ChatBlock[] = []

    for (const block of blocks) {
        if (block.kind !== 'cli-output') {
            merged.push(block)
            continue
        }

        const prev = merged[merged.length - 1]
        if (
            prev
            && prev.kind === 'cli-output'
            && prev.source === block.source
            && canMergeOutput(prev, block)
        ) {
            const separator = prev.text.endsWith('\n') || block.text.startsWith('\n') ? '' : '\n'
            // The command-name block (`prev`) carries the assistant message's
            // metadata; the stdout follow-up (`block`) is a synthetic split
            // with no first-class metadata of its own. Always prefer prev's
            // values; fall back to block only if prev is missing one.
            merged[merged.length - 1] = {
                ...prev,
                text: `${prev.text}${separator}${block.text}`,
                invokedAt: prev.invokedAt ?? block.invokedAt,
                durationMs: prev.durationMs ?? block.durationMs,
                usage: prev.usage ?? block.usage,
                model: prev.model ?? block.model
            }
            continue
        }

        merged.push(block)
    }

    return merged
}
