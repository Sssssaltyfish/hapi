const WINDOWS_ABSOLUTE_PATH = /^[A-Za-z]:[\\/]|^\\\\/
const POSIX_ABSOLUTE_PATH = /^\//

export function isWindowsAbsolutePath(path: string): boolean {
    return WINDOWS_ABSOLUTE_PATH.test(path)
}

/** Normalize filesystem components in the session's path dialect. */
export function resolveLexicalPath(path: string, windows = isWindowsAbsolutePath(path)): string | null {
    const value = windows ? path.replace(/\\/g, '/') : path
    const unc = windows && /^\/\/[^/]+\/[^/]+/.exec(value)
    const root = unc ? unc[0] + '/' : (windows && /^[A-Za-z]:\//.exec(value)?.[0]) || (value.startsWith('/') ? '/' : '')
    const parts: string[] = []
    for (const part of value.slice(root.length).split('/')) {
        if (!part || part === '.') continue
        if (part === '..') {
            if (!parts.length) return null
            parts.pop()
        } else parts.push(part)
    }
    const result = root + parts.join('/')
    return windows && root ? result.replace(/\//g, '\\') : result
}

function joinPosix(root: string, relativePath: string): string {
    if (POSIX_ABSOLUTE_PATH.test(relativePath)) return relativePath
    // Keep every relative-path character: POSIX filenames may contain
    // backslashes, so only `/` is a separator here.
    return `${root.replace(/\/+$/, '')}/${relativePath}`
}

function joinWindows(root: string, relativePath: string): string {
    if (WINDOWS_ABSOLUTE_PATH.test(relativePath)) return relativePath
    const trimmedRoot = root.replace(/[\\/]+$/, '')
    const base = trimmedRoot === '' ? '\\' : `${trimmedRoot}\\`
    return `${base}${relativePath.replace(/\//g, '\\')}`
}

/**
 * Resolve a workspace-relative path against a session's working directory.
 *
 * The platform is decided by the workspace root, not by the shape of the
 * relative path: on a POSIX workspace a relative entry like `C:\notes.txt` is a
 * legal filename and must still be joined. Relative paths from git status /
 * ripgrep always use forward slashes; on Windows we re-join with backslashes.
 */
export function resolveAbsoluteFilePath(
    workspacePath: string | null | undefined,
    relativePath: string
): string {
    if (!relativePath) return workspacePath ?? ''

    const root = workspacePath ?? ''
    if (!root) return relativePath

    return root.startsWith('/')
        ? joinPosix(root, relativePath)
        : joinWindows(root, relativePath)
}
