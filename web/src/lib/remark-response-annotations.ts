import { buildNativeThreadHref } from '@hapi/protocol/sessionCitation'

type MarkdownNode = {
    type?: string
    value?: string
    url?: string
    children?: MarkdownNode[]
}

export function parseResponseAnnotationHref(href: string | undefined) {
    const match = /^hapi-annotation:([1-9]\d*)(?:\/([\w-]+))?$/.exec(href ?? '')
    if (!match) return null
    const index = Number(match[1])
    return Number.isSafeInteger(index) ? { index, annotationId: match[2] } : null
}

/** Interpret Codex's inline references only in prose, preserving code and links. */
export function remarkCodexReferences() {
    return (tree: MarkdownNode) => {
        const visit = (node: MarkdownNode) => {
            if (!node.children || ['code', 'inlineCode', 'link', 'linkReference'].includes(node.type ?? '')) return
            node.children = node.children.flatMap(child => {
                if (child.type !== 'text') { visit(child); return [child] }
                const value = child.value ?? ''
                const parts: MarkdownNode[] = []
                let offset = 0
                const directive = /:codex-annotation\{\s*index\s*=\s*(["'])([1-9]\d*)\1(?:\s+id\s*=\s*(["'])([\w-]+)\3)?\s*\}|::created-thread\{threadId="([\w-]+)"\}/g
                for (const match of value.matchAll(directive)) {
                    const start = match.index!
                    const threadId = match[5]
                    if (value[start - 1] === ':' || (!threadId && !Number.isSafeInteger(Number(match[2])))) continue
                    if (start > offset) parts.push({ type: 'text', value: value.slice(offset, start) })
                    const url = threadId ? buildNativeThreadHref(threadId) : `hapi-annotation:${match[2]}${match[4] ? '/' + match[4] : ''}`
                    parts.push({ type: 'link', url, children: threadId ? [] : [{ type: 'text', value: match[0] }] })
                    offset = start + match[0].length
                }
                if (!parts.length) return [child]
                if (offset < value.length) parts.push({ type: 'text', value: value.slice(offset) })
                return parts
            })
        }
        visit(tree)
    }
}
