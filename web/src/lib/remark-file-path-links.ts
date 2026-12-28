import { getInlineMediaMimeType, INLINE_MEDIA_FILE_EXTENSIONS } from './generatedInlineMedia'

const FILE_PATH_HREF_PREFIX = 'hapi-file:'
// Encoded Windows abs handoff: raw `C:\…` is URI-normalized to `%5C` before <A>,
// which breaks drive detection. Candidate scheme preserves the path through hast.
const FILE_PATH_CANDIDATE_HREF_PREFIX = 'hapi-file-candidate:'

const PATH_PATTERN = /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s`"'<>]+|(?:[A-Za-z]:[\\/]|\\\\|~?\/|\.\.?\/|[\w.-]+[\\/])[^\s`"'<>，。；！？()[\]{},;]*\.[A-Za-z0-9]{1,12}(?::\d+(?::\d+|-\d+)?|#L\d+(?:-L?\d+)?)?|[\w.-]+\.[A-Za-z0-9]{1,12}(?::\d+(?::\d+|-\d+)?|#L\d+(?:-L?\d+)?)?/g

const TRAILING_PUNCTUATION = new Set(['.', ',', ';', ':', '!', '?'])
// Extensions that autolink to the session file viewer. Kept intentionally
// allowlisted (not "any dotted word") to avoid turning prose like "Node.js" or
// domains into dead file links. Additions target formats agents actually cite
// when handing over work: diagram sources (mmd/puml), docs (rst/adoc/tex),
// tabular data (csv/tsv), config/schema (ini/conf/env/proto/graphql/prisma),
// and common languages not already covered. TLD-lookalikes (org/com/io/dev/co)
// are deliberately excluded so URLs like "example.org" don't autolink.
export const COMMON_FILE_EXTENSIONS = new Set([
    ...INLINE_MEDIA_FILE_EXTENSIONS,
    'adoc', 'astro', 'bat', 'c', 'cfg', 'cjs', 'conf', 'cpp', 'css', 'csv',
    'env', 'go', 'gql', 'gradle', 'graphql', 'h', 'hpp', 'html', 'ini', 'java',
    'js', 'json', 'jsx', 'kt', 'lock', 'md', 'mdx', 'mjs', 'mmd', 'php',
    'prisma', 'properties', 'proto', 'ps1', 'puml', 'py', 'rb', 'rs', 'rst', 'scss', 'sh',
    'sql', 'svelte', 'swift', 'tex', 'toml', 'ts', 'tsv', 'tsx', 'txt', 'vue',
    'xml', 'yaml', 'yml', 'zsh'
])

type MarkdownNode = {
    type?: string
    value?: string
    url?: string
    title?: string | null
    data?: { hProperties: { 'data-inferred-media': string } }
    children?: MarkdownNode[]
}

function createFileHref(path: string): string {
    return `${FILE_PATH_HREF_PREFIX}${encodeURIComponent(path)}`
}

export function decodeFilePathHref(href: string): string | null {
    if (!href.startsWith(FILE_PATH_HREF_PREFIX)) return null
    try {
        return decodeURIComponent(href.slice(FILE_PATH_HREF_PREFIX.length))
    } catch {
        return null
    }
}

export function decodeFilePathCandidateHref(href: string): string | null {
    // Unwrap the transport encoding once. URL escapes in the path itself
    // belong to the filesystem link resolver.
    const match = /^hapi-file-candidate:(.+)$/i.exec(href.trimStart())
    if (!match) return null
    try { return decodeURIComponent(match[1]) } catch { return null }
}

function createFileCandidateHref(path: string): string {
    return `${FILE_PATH_CANDIDATE_HREF_PREFIX}${encodeURIComponent(path)}`
}

function splitTrailingPunctuation(value: string): { path: string; trailing: string } {
    let path = value
    let trailing = ''

    while (path.length > 0) {
        const last = path[path.length - 1]
        if (TRAILING_PUNCTUATION.has(last)) {
            trailing = last + trailing
            path = path.slice(0, -1)
            continue
        }
        if (last === ')' && path.split('(').length <= path.split(')').length) {
            trailing = last + trailing
            path = path.slice(0, -1)
            continue
        }
        if (last === ']' || last === '}') {
            trailing = last + trailing
            path = path.slice(0, -1)
            continue
        }
        break
    }

    return { path, trailing }
}

function stripLineSuffix(value: string): string {
    return value.replace(/(?::\d+(?::\d+|-\d+)?|#L\d+(?:-L?\d+)?)$/, '')
}

function hasKnownFileExtension(value: string): boolean {
    const path = stripLineSuffix(value).toLowerCase()
    const ext = path.slice(path.lastIndexOf('.') + 1)
    return COMMON_FILE_EXTENSIONS.has(ext)
}

function isWindowsAbsolutePath(value: string): boolean {
    return /^[A-Za-z]:[\\/]/.test(value)
}

function shouldLinkPath(value: string): boolean {
    if (value.includes('://')) return false
    const path = stripLineSuffix(value)
    if (path.length < 3) return false
    if (path.startsWith('/') || path.startsWith('~/')) return false
    if (path.startsWith('../') || path.includes('/../')) return false
    // Windows abs: autolink with the raw path (not hapi-file:) so <A> can
    // apply workspace containment before painting FilePathAnchor.
    if (isWindowsAbsolutePath(path)) return hasKnownFileExtension(path)
    if (path.includes('/')) return hasKnownFileExtension(path)
    return hasKnownFileExtension(path)
}

/** Autolink href: Windows abs uses candidate encoding so backslashes survive hast. */
function needsHostContext(path: string): boolean {
    return isWindowsAbsolutePath(path) || /^(?:\/|\\\\|~\/|\.\.\/)/.test(path)
}

function linkableTextPath(path: string): boolean {
    return needsHostContext(path) ? !path.startsWith('//') && hasKnownFileExtension(path) : shouldLinkPath(path)
}

function createAutolinkHref(filePath: string): string {
    if (needsHostContext(filePath)) return createFileCandidateHref(filePath)
    return createFileHref(filePath)
}

// A filename in prose can describe a remote file or an example. Mark the
// guess here, before explicit Markdown links and inferred paths look alike.
function inferredMedia(path: string) {
    if (/[\\/]/.test(path) || !getInlineMediaMimeType(path)) return {}
    return { data: { hProperties: { 'data-inferred-media': 'true' } } }
}

function linkTextNode(node: MarkdownNode): MarkdownNode[] {
    const value = node.value ?? ''
    const parts: MarkdownNode[] = []
    let lastIndex = 0

    PATH_PATTERN.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = PATH_PATTERN.exec(value)) !== null) {
        const rawMatch = match[0]
        // Consume the whole URL so its pathname cannot be matched as local prose.
        if (rawMatch.includes('://') && !/^file:\/\/(?:localhost)?\/(?![/\\])/i.test(rawMatch)) continue
        const previousChar = match.index > 0 ? value[match.index - 1] : ''
        if (previousChar === ':' || previousChar === '/' || previousChar === '\\' || previousChar === '.') {
            continue
        }
        const { path: displayPath, trailing } = splitTrailingPunctuation(rawMatch)
        const filePath = stripLineSuffix(displayPath)

        const fileUri = /^file:/i.test(displayPath)
        if (!fileUri && !linkableTextPath(filePath)) {
            continue
        }

        if (match.index > lastIndex) {
            parts.push({ type: 'text', value: value.slice(lastIndex, match.index) })
        }
        parts.push({
            type: 'link',
            url: fileUri ? createFileCandidateHref(displayPath) : createAutolinkHref(displayPath),
            title: null,
            ...inferredMedia(filePath),
            children: [{ type: 'text', value: displayPath }]
        })
        if (trailing) {
            parts.push({ type: 'text', value: trailing })
        }
        lastIndex = match.index + rawMatch.length
    }

    if (parts.length === 0) return [node]
    if (lastIndex < value.length) {
        parts.push({ type: 'text', value: value.slice(lastIndex) })
    }
    return parts
}

// Convert an `inlineCode` node whose ENTIRE value is a single linkable file
// path into a link wrapping an inlineCode (preserving monospace styling).
//
// Intentionally conservative: only whole-value, whitespace-free values that the
// path pattern matches end-to-end are linked. This keeps real code snippets
// (`npm run build`, `str.split()`, `Math.PI`, `a.b.c`) untouched — they either
// contain whitespace, non-path characters, or a non-allowlisted extension.
function linkInlineCodeNode(node: MarkdownNode): MarkdownNode | null {
    const raw = node.value ?? ''
    const trimmed = raw.trim()
    if (trimmed.length === 0) return null
    const filePath = stripLineSuffix(trimmed)
    if (/^file:\/\/(?:localhost)?\/(?![/\\])/i.test(filePath)) {
        return { type: 'link', url: createFileCandidateHref(trimmed), children: [{ type: 'inlineCode', value: trimmed }] }
    }
    // Code spans delimit the whole filename, including Unicode and spaces
    // in explicit paths. Keep shell fragments and expressions as code.
    if (!/^(?:[A-Za-z]:)?[\p{L}\p{M}\p{N}_~. /\\-]+$/u.test(filePath)
        || (/\s/.test(filePath) && !needsHostContext(filePath))) return null
    if (!linkableTextPath(filePath)) return null

    return {
        type: 'link',
        url: createAutolinkHref(trimmed),
        ...inferredMedia(filePath),
        title: null,
        children: [{ type: 'inlineCode', value: trimmed }]
    }
}

// Rewrite an explicit markdown link `[label](…file.ext)` into a `hapi-file:` href
// so it opens the session file viewer instead of dead-ending in the SPA router.
//
// Accepts:
// - repo-relative allowlisted paths (including `./` and `#fragment` / `:line` stripped)
//
// Still rejects: POSIX/Windows abs / `~/` (need session cwd — handled fail-closed in <A>),
// `../`, scheme-bearing URLs, and non-file targets (`/settings`, `#section`).
function rewriteFileLinkNode(node: MarkdownNode): void {
    if (node.type !== 'link') return
    const url = node.url
    if (!url) return
    if (url.startsWith(FILE_PATH_HREF_PREFIX)) return

    // Strip #fragment / ?query so `file.md#section` can still rewrite.
    const hashIdx = url.indexOf('#')
    const queryIdx = url.indexOf('?')
    let cut = -1
    if (hashIdx >= 0 && queryIdx >= 0) cut = Math.min(hashIdx, queryIdx)
    else if (hashIdx >= 0) cut = hashIdx
    else if (queryIdx >= 0) cut = queryIdx
    const withoutMeta = cut >= 0 ? url.slice(0, cut) : url

    const target = stripLineSuffix(withoutMeta)

    // Absolute paths (POSIX or Windows) need the chat file policy —
    // leave POSIX for <A>; encode Windows as candidate so
    // backslashes survive mdast→hast URI normalization.
    if (isWindowsAbsolutePath(target)) {
        node.url = createFileCandidateHref(url)
        return
    }
    if (target.startsWith('/') && !target.startsWith('//')) return
    if (target.includes(':')) return

    if (!shouldLinkPath(target)) return

    // Keep the original URL for media links so spaces, fragments and other
    // escapes reach the shared file and media renderers intact.
    if (target === withoutMeta && getInlineMediaMimeType(target)) return

    node.url = createFileHref(/(?::\d+(?::\d+|-\d+)?|#L\d+(?:-L?\d+)?)$/.test(url) ? url : target)
}

export type RemarkFilePathLinksOptions = {
    // Standalone previews keep the original href to resolve it against the source file.
    rewriteExplicitLinks?: boolean
}

function visit(
    node: MarkdownNode,
    parentType: string | null,
    rewriteExplicitLinks: boolean
): void {
    if (!node.children) return
    if (parentType === 'link' || parentType === 'linkReference') return

    const nextChildren: MarkdownNode[] = []
    for (const child of node.children) {
        if (child.type === 'text') {
            nextChildren.push(...linkTextNode(child))
            continue
        }
        if (child.type === 'inlineCode') {
            nextChildren.push(linkInlineCodeNode(child) ?? child)
            continue
        }
        // Keep local file URLs inside HAPI's session viewer on both Markdown
        // surfaces. Never hand a file: URL to the browser to open.
        if ((child.type === 'link' || child.type === 'image' || child.type === 'definition')
            && child.url && /^file:\/\/(?:localhost)?\/(?![/\\])/i.test(child.url)) {
            child.url = createFileCandidateHref(child.url)
            nextChildren.push(child)
            continue
        }
        if (child.type === 'link') {
            if (rewriteExplicitLinks) rewriteFileLinkNode(child)
            nextChildren.push(child)
            continue
        }
        visit(child, child.type ?? null, rewriteExplicitLinks)
        nextChildren.push(child)
    }
    node.children = nextChildren
}

export function remarkFilePathLinks(options: RemarkFilePathLinksOptions = {}) {
    const rewriteExplicitLinks = options.rewriteExplicitLinks !== false
    return (tree: MarkdownNode) => visit(tree, null, rewriteExplicitLinks)
}
