import type { Processor } from 'unified'

const PREFIX = '\uE200visualize\uE202'
const END = 0xE201
const TOKEN = 'hapiVisualization'
const DIRECTIVE = '::codex-inline-vis{'
const DIRECTIVE_TOKEN = 'hapiVisualizationDirective'
const AGENT_EMBED = '<agent-embed'
const MAX_MARKER_LENGTH = 16 * 1024

export type VisualizationReference = { path: string; mode?: 'wide'; title?: string }

function validateReference(payload: Partial<VisualizationReference> | null): VisualizationReference | null {
    const path = payload?.path
    if (typeof path !== 'string' || !/\.html?$/i.test(path) || /[\x00-\x1f\x7f]/.test(path)) return null

    const windowsDrive = /^[a-z]:[\\/][^\\/]/i.test(path)
    const windowsShare = /^\\\\(?![?.][\\/])[^\\/]+[\\/][^\\/]+[\\/][^\\/]/.test(path)
    const posix = /^\/[^/]/.test(path)
    if (!windowsDrive && !windowsShare && !posix) return null

    const title = typeof payload?.title === 'string' ? payload.title.trim().slice(0, 250) : undefined
    return { path, mode: payload?.mode === 'wide' ? 'wide' : undefined, title: title || undefined }
}

export function parseVisualizationReference(value: string): VisualizationReference | null {
    try {
        return validateReference(JSON.parse(value) as Partial<VisualizationReference> | null)
    } catch {
        return null
    }
}

function parseDirective(value: string): VisualizationReference | null {
    // Desktop's directive attributes preserve ordinary Windows backslashes.
    // Read the raw source, not Markdown's decoded text or a JSON string.
    const match = /^::codex-inline-vis\{(?:path|file)="([^"\r\n]+)"((?:[ \t]+(?:title|mode|expandable)="[^"\r\n]*")*)\}[ \t]*$/.exec(value)
    if (!match) return null
    const attributes = Object.fromEntries([...match[2].matchAll(/([a-z]+)="([^"]*)"/g)].map(([, key, value]) => [key, value]))
    return validateReference({ path: match[1], title: attributes.title, mode: attributes.mode === 'wide' ? 'wide' : undefined })
}

// Read the attributes of a single empty Antigravity widget. Template content
// stays inert; only the validated path reaches the existing file reader.
function parseAgentEmbed(value: string): VisualizationReference | null {
    if (!value.startsWith(AGENT_EMBED) || value.length > MAX_MARKER_LENGTH || typeof document === 'undefined') return null
    if (!/^<agent-embed\s+[^<>]+(?:\/\s*>|>\s*<\/agent-embed\s*>)\s*$/.test(value)) return null
    const template = document.createElement('template')
    template.innerHTML = value
    const element = template.content.firstElementChild
    const src = element?.getAttribute('src')?.trim()
    if (!src) return null
    let path = src
    if (/^file:/i.test(src)) {
        try {
            const url = new URL(src)
            if (url.host || /%2f|%5c/i.test(url.pathname)) return null
            path = decodeURIComponent(url.pathname).replace(/^\/(?=[a-z]:\/)/i, '')
        } catch {
            return null
        }
    }
    return validateReference({ path, title: element?.getAttribute('title') ?? undefined })
}

type Code = number | null
type State = (code: Code) => State | undefined
type Token = { type: string }
type Effects = { enter(type: string): void; consume(code: Code): void; exit(type: string): Token }
type MarkdownNode = {
    type: string
    value?: string
    children?: MarkdownNode[]
    data?: unknown
    position?: { start: { offset?: number }; end: { offset?: number } }
}
type CompileContext = {
    enter(node: MarkdownNode, token: Token): void
    exit(token: Token): void
    sliceSerialize(token: Token): string
}

function visualizationNode(value: string, reference: VisualizationReference): MarkdownNode {
    return {
        type: TOKEN,
        value,
        data: {
            hName: 'hapi-visualization',
            hProperties: { dataPath: reference.path, dataMode: reference.mode, title: reference.title },
            hChildren: [{ type: 'text', value }],
        },
    }
}

// Recognize the reference as Markdown text syntax so raw JSON escapes and
// punctuation never become emphasis, links, or separate text nodes.
function tokenize(this: { sliceSerialize(token: Token): string }, effects: Effects, ok: State, nok: State): State {
    const serialize = this.sliceSerialize.bind(this)
    let prefixIndex = 0
    let length = 0
    let quoted = false
    let escaped = false

    return start

    function start(code: Code) {
        effects.enter(TOKEN)
        return prefix(code)
    }

    function prefix(code: Code): State | undefined {
        if (code !== PREFIX.charCodeAt(prefixIndex)) return nok(code)
        effects.consume(code)
        prefixIndex++
        return prefixIndex === PREFIX.length ? body : prefix
    }

    function body(code: Code): State | undefined {
        // Micromark represents line endings as -5/-4/-3 and EOF as null.
        if (code === null || code < -2 || ++length > MAX_MARKER_LENGTH) return nok(code)
        if (code === END && !quoted) {
            effects.consume(code)
            const token = effects.exit(TOKEN)
            return parseVisualizationReference(serialize(token).slice(PREFIX.length, -1)) ? ok : nok
        }
        if (escaped) escaped = false
        else if (quoted && code === 92) escaped = true
        else if (code === 34) quoted = !quoted
        effects.consume(code)
        return body
    }
}

function tokenizeDirective(this: { sliceSerialize(token: Token): string }, effects: Effects, ok: State, nok: State): State {
    const serialize = this.sliceSerialize.bind(this)
    let length = 0
    let prefix = DIRECTIVE
    return start

    function start(code: Code) {
        if (code === 60) prefix = AGENT_EMBED
        effects.enter(DIRECTIVE_TOKEN)
        return line(code)
    }

    function line(code: Code): State | undefined {
        if (code === null || code < -2) {
            const token = effects.exit(DIRECTIVE_TOKEN)
            const value = serialize(token)
            return (prefix === AGENT_EMBED ? parseAgentEmbed(value) : parseDirective(value)) ? ok(code) : nok(code)
        }
        if (length < prefix.length && code !== prefix.charCodeAt(length)) return nok(code)
        if (++length > MAX_MARKER_LENGTH) return nok(code)
        effects.consume(code)
        return line
    }
}

export function remarkVisualizations(this: Processor) {
    const data = this.data()
    const syntax = (data.micromarkExtensions ??= []) as unknown[]
    const compiler = (data.fromMarkdownExtensions ??= []) as unknown[]
    syntax.push({
        text: { [PREFIX.charCodeAt(0)]: { tokenize } },
        flow: {
            [DIRECTIVE.charCodeAt(0)]: { tokenize: tokenizeDirective },
            [AGENT_EMBED.charCodeAt(0)]: { tokenize: tokenizeDirective },
        },
    })
    compiler.push({
        enter: {
            [TOKEN](this: CompileContext, token: Token) {
                const value = this.sliceSerialize(token)
                const reference = parseVisualizationReference(value.slice(PREFIX.length, -1))!
                this.enter(visualizationNode(value, reference), token)
            },
            [DIRECTIVE_TOKEN](this: CompileContext, token: Token) {
                const value = this.sliceSerialize(token)
                this.enter(visualizationNode(value, (value.startsWith(AGENT_EMBED) ? parseAgentEmbed(value) : parseDirective(value))!), token)
            },
        },
        exit: {
            [TOKEN](this: CompileContext, token: Token) { this.exit(token) },
            [DIRECTIVE_TOKEN](this: CompileContext, token: Token) { this.exit(token) },
        },
    })

    return (tree: MarkdownNode, file: { toString(): string }) => {
        const source = file.toString()
        // Some providers omit Codex's private-use delimiters. Recover those
        // malformed references only as standalone top-level paragraphs.
        // Read its source span so Markdown never changes JSON escaping.
        for (const node of tree.children ?? []) {
            const start = node.position?.start.offset
            const end = node.position?.end.offset
            if (node.type !== 'paragraph' || start === undefined || end === undefined || end - start > MAX_MARKER_LENGTH) continue
            const value = source.slice(start, end)
            const payload = /^visualize(\{[^\r\n]*\})[ \t]*$/.exec(value)?.[1]
            const reference = payload ? parseVisualizationReference(payload) : null
            if (reference) node.children = [visualizationNode(value, reference)]
        }
        function visit(node: MarkdownNode, literal: boolean) {
            if (!node.children) return
            const childrenAreLiteral = literal || node.type === 'link' || node.type === 'linkReference'
            if (!childrenAreLiteral) {
                for (let i = 0; i < node.children.length; i++) {
                    const child = node.children[i]
                    if (child.type !== 'html' || !child.value?.startsWith(AGENT_EMBED)) continue
                    const next = node.children[i + 1]
                    const paired = next?.type === 'html' && next.value === '</agent-embed>'
                    const value = child.value + (paired ? next.value : '')
                    const reference = parseAgentEmbed(value)
                    if (reference) node.children.splice(i, paired ? 2 : 1, visualizationNode(value, reference))
                }
            }
            node.children = node.children.map(child => {
                if (childrenAreLiteral && child.type === TOKEN) return { type: 'text', value: child.value }
                visit(child, childrenAreLiteral)
                return child
            })
        }
        visit(tree, false)
    }
}
