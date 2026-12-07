/**
 * Fail-closed policy for scheme-less markdown hrefs in chat.
 *
 * Product rule (#1452): never paint a clickable control that SPA-404s.
 * Session file links open the viewer. Known in-app routes stay navigable.
 * Automatically loaded media can request workspace-only resolution.
 */

import { COMMON_FILE_EXTENSIONS, decodeFilePathCandidateHref, decodeFilePathHref } from '@/lib/remark-file-path-links'
import { isWindowsAbsolutePath, resolveAbsoluteFilePath, resolveLexicalPath } from '@/lib/file-path'

export type MarkdownHrefDecision =
    | { action: 'navigate' }
    | { action: 'file'; path: string }
    | { action: 'inert' }

type FileLinkHost = {
    workspacePath?: string | null
    homeDir?: string
    hostFileLinks?: boolean
    filePath?: string
}

/** Prose links start at the session cwd; links inside a file start at that file. */
export function resolveSessionMarkdownHref(href: string, host: FileLinkHost): MarkdownHrefDecision {
    const linked = decodeFilePathHref(href)
    let target = linked ?? decodeFilePathCandidateHref(href) ?? href
    if (/^file:/i.test(target)) {
        if (!/^file:\/\/(?:localhost)?\/(?![/\\])/i.test(target)) return { action: 'inert' }
        try {
            const url = new URL(target)
            if (url.host || /%2f/i.test(url.pathname) || (isWindowsAbsolutePath(host.workspacePath ?? '') && /%5c/i.test(url.pathname))) return { action: 'inert' }
            target = url.pathname + url.search + url.hash
        } catch { return { action: 'inert' } }
    }
    if (/^[A-Za-z][A-Za-z\d+.-]*:/.test(stripLineSuffix(target)) && !/^[A-Za-z]:(?:[\\/]|%5c)/i.test(target)) {
        return { action: 'inert' }
    }
    if (host.filePath) {
        const relative = resolveMarkdownRelativePath(host.filePath, target, host.workspacePath ?? null, host.hostFileLinks)
        if (relative) return { action: 'file', path: relative }
        if (/^\.\.?[/\\]/.test(target)) return { action: 'inert' }
    }
    // The serving machine authorizes the read when the viewer opens.
    return classifyNoSchemeHref(target, host)
}

const STATIC_SPA_PATHS = new Set([
    '/',
    '/browse',
    '/share',
    '/sessions',
    '/settings',
    '/settings/general',
    '/settings/display',
    '/settings/chat',
    '/settings/voice',
    '/settings/voice/voices',
    '/settings/voice/advanced',
    '/settings/machines',
    '/settings/about',
    '/settings/storage',
    '/settings/usage',
])

// /sessions/<id> plus known children only (files | file | terminal).
const SESSION_SPA_PATH =
    /^\/sessions\/[^/]+(?:\/(?:files|file|terminal))?\/?$/

export function splitHrefMeta(href: string): { path: string; suffix: string } {
    const hashIdx = href.indexOf('#')
    const queryIdx = href.indexOf('?')
    let cut = -1
    if (hashIdx >= 0 && queryIdx >= 0) cut = Math.min(hashIdx, queryIdx)
    else if (hashIdx >= 0) cut = hashIdx
    else if (queryIdx >= 0) cut = queryIdx
    if (cut < 0) return { path: href, suffix: '' }
    return { path: href.slice(0, cut), suffix: href.slice(cut) }
}

function stripLineSuffix(value: string): string {
    return value.replace(/:\d+(?::\d+|-\d+)?$/, '')
}



export function hasKnownFileExtension(value: string): boolean {
    const path = stripLineSuffix(value).toLowerCase()
    const dot = path.lastIndexOf('.')
    if (dot < 0 || dot === path.length - 1) return false
    const ext = path.slice(dot + 1)
    return COMMON_FILE_EXTENSIONS.has(ext)
}

export function isKnownSpaHref(
    href: string,
    options: { baseUrl?: string } = {}
): boolean {
    if (href.startsWith('#') || href.startsWith('?')) return true
    if (href.startsWith('//')) return false
    const { path: raw } = splitHrefMeta(href)
    const path = raw.replace(/\/+$/, '') || '/'
    const rawBase = options.baseUrl ?? (import.meta.env.BASE_URL as string | undefined) ?? '/'
    const base = rawBase === '/' ? '' : rawBase.replace(/\/+$/, '')
    const routePath =
        base && (path === base || path.startsWith(`${base}/`))
            ? path.slice(base.length) || '/'
            : path
    if (STATIC_SPA_PATHS.has(routePath)) return true
    return SESSION_SPA_PATH.test(routePath)
}

export function inferHomeDir(workspacePath: string): string | null {
    if (workspacePath === '/root' || workspacePath.startsWith('/root/')) return '/root'
    const posix = workspacePath.match(/^(\/(?:home|Users)\/[^/]+)/)
    if (posix) return posix[1]
    const win = workspacePath.match(/^([A-Za-z]:[\\/]Users[\\/][^\\/]+)/i)
    if (win) return win[1]
    return null
}

export function expandTildePath(path: string, workspacePath: string | null | undefined, homeDir?: string): string | null {
    if (path !== '~' && !path.startsWith('~/')) return null
    const home = homeDir || (workspacePath && inferHomeDir(workspacePath))
    if (!home) return null
    return path === '~' ? home : resolveAbsoluteFilePath(home, path.slice(2))
}
export function isWithinWorkspace(absPath: string, workspacePath: string): boolean {
    const windows = isWindowsAbsolutePath(workspacePath)
    const normalize = (value: string) => {
        const path = resolveLexicalPath(value, windows)
        return windows ? path?.replace(/\\/g, '/').toLowerCase() : path
    }
    const target = normalize(absPath)
    const root = normalize(workspacePath)
    if (!target || !root) return false
    return target === root || target.startsWith(root.replace(/\/$/, '') + '/')
}

function isRepoRelativeCandidate(path: string): boolean {
    if (path.includes('://')) return false
    if (path.startsWith('/') || path.startsWith('~/') || path === '~') return false
    if (path.startsWith('../') || path.includes('/../')) return false
    // Drive-qualified paths need workspace containment — never treat as relative.
    if (isWindowsAbsolutePath(path)) return false
    return hasKnownFileExtension(path)
}

function looksPathLike(path: string): boolean {
    if (!path) return false
    if (path === '~' || path.startsWith('~/') || path.startsWith('./') || path.startsWith('../')) return true
    if (path.startsWith('/') || isWindowsAbsolutePath(path)) return true
    if (path.includes('/') || path.includes('\\')) return true
    return hasKnownFileExtension(path)
}

/**
 * Classify a scheme-less markdown href for the chat <A> renderer.
 *
 * @param workspacePath session metadata.path when available (enables ~/ expansion + containment)
 */
export function classifyNoSchemeHref(
    href: string,
    options: { workspacePath?: string | null; homeDir?: string; hostFileLinks?: boolean } = {}
): MarkdownHrefDecision {
    const trimmed = href.trim()
    if (!trimmed) return { action: 'inert' }

    // Protocol-relative URLs keep browser navigation (existing policy).
    if (trimmed.startsWith('//')) return { action: 'navigate' }

    if (isKnownSpaHref(trimmed)) return { action: 'navigate' }

    const { path: rawPath } = splitHrefMeta(trimmed)
    // mdast→hast percent-encodes spaces etc.; compare against literal workspace.
    let decodedPath: string
    try {
        decodedPath = decodeURIComponent(rawPath)
    } catch {
        return { action: 'inert' }
    }
    const workspacePath = options.workspacePath ?? null
    // A leading URL slash is not part of a Windows drive path. Keep it when
    // the thread uses POSIX paths, where /C:/... can be a real directory.
    const path = stripLineSuffix(
        workspacePath && isWindowsAbsolutePath(workspacePath) && /^\/[A-Za-z]:[\\/]/.test(decodedPath)
            ? decodedPath.slice(1)
            : decodedPath
    )

    // A viewer link can reference any file, including unrecognized extensions.
    if (options.hostFileLinks && !path.includes('://')) {
        if (isWindowsAbsolutePath(path) || path.startsWith('/')) {
            return { action: 'file', path }
        }
        if (path.startsWith('~/')) {
            const expanded = expandTildePath(path, workspacePath, options.homeDir)
            return expanded ? { action: 'file', path: expanded } : { action: 'inert' }
        }
        if (!path.includes(':') && (path.includes('/') || path.includes('\\') || /\.[^./\\]+$/.test(path))) {
            return { action: 'file', path }
        }
    }

    if (isRepoRelativeCandidate(path)) {
        return { action: 'file', path }
    }

    // Absolute / tilde targets need workspace metadata so we can fail closed on
    // out-of-tree paths (remark deliberately does not rewrite POSIX abs).
    if (isWindowsAbsolutePath(path) && hasKnownFileExtension(path)) {
        if (!workspacePath || !isWithinWorkspace(path, workspacePath)) {
            return { action: 'inert' }
        }
        return { action: 'file', path }
    }

    if (path.startsWith('/') && hasKnownFileExtension(path)) {
        if (!workspacePath || !isWithinWorkspace(path, workspacePath)) {
            return { action: 'inert' }
        }
        return { action: 'file', path }
    }

    if (path.startsWith('~/') || path === '~') {
        if (!hasKnownFileExtension(path)) return { action: 'inert' }
        const expanded = expandTildePath(path, workspacePath, options.homeDir)
        if (!expanded) return { action: 'inert' }
        if (!workspacePath || !isWithinWorkspace(expanded, workspacePath)) {
            return { action: 'inert' }
        }
        return { action: 'file', path: expanded }
    }

    if (looksPathLike(path)) return { action: 'inert' }

    // Non-path leftovers (rare bare tokens) — do not invent SPA routes.
    return { action: 'inert' }
}

/**
 * Resolve a relative href/src against the directory of the Markdown file that
 * contains it. Returns null for URLs, absolute/home paths, fragment-only hrefs,
 * paths that `..` out of the file's root, and absolute results outside the workspace.
 */
export function resolveMarkdownRelativePath(
    markdownFilePath: string,
    href: string,
    workspacePath: string | null,
    hostFileLinks = false
): string | null {
    const { path: rawPath } = splitHrefMeta(href.trim())
    if (!rawPath || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(stripLineSuffix(rawPath)) || /^[/~]/.test(rawPath)) return null
    let path: string
    try {
        path = decodeURIComponent(rawPath)
    } catch {
        return null
    }
    const windows = isWindowsAbsolutePath(workspacePath || markdownFilePath)
    if (windows && /^[\\/]|^[A-Za-z]:/.test(path)) return null
    const lastSeparator = windows ? Math.max(markdownFilePath.lastIndexOf('/'), markdownFilePath.lastIndexOf('\\')) : markdownFilePath.lastIndexOf('/')
    const joined = markdownFilePath.slice(0, lastSeparator + 1) + stripLineSuffix(path)
    const resolved = resolveLexicalPath(joined, windows)
    if (resolved === null && hostFileLinks && workspacePath && !/^(?:\/|[A-Za-z]:|\\\\)/.test(markdownFilePath)) {
        return resolveLexicalPath(resolveAbsoluteFilePath(workspacePath, joined), windows)
    }
    if (resolved && (resolved.startsWith('/') || isWindowsAbsolutePath(resolved))) {
        return hostFileLinks || (workspacePath && isWithinWorkspace(resolved, workspacePath)) ? resolved : null
    }
    return resolved
}
