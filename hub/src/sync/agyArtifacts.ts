import { posix, win32 } from 'node:path'
import type { RpcGateway } from './rpcGateway'

type Files = Pick<RpcGateway, 'listWorkspaceDirectory' | 'readWorkspaceFile'>
const sidecar = '.metadata.json'
const media = /\.(?:png|jpe?g|gif|webp|svg|mp4|webm|wav|mp3|ogg)$/i

// The runner resolves these paths and enforces its configured workspace roots.
// The browser supplies neither the machine, the home directory nor the AGY id.
export function agyArtifacts(files: Files, machine: string, home: string, conversation: string) {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(conversation)) {
        throw new Error('Invalid Antigravity conversation ID')
    }
    const path = win32.isAbsolute(home) && !home.startsWith('/') ? win32 : posix
    if (!path.isAbsolute(home)) throw new Error('Runner home directory unavailable')
    const cwd = path.join(home, '.gemini', 'antigravity-cli', 'brain', conversation)

    async function published(only?: string) {
        const listing = await files.listWorkspaceDirectory(machine, { cwd, path: '.' })
        if (!listing.success) {
            if (listing.error?.includes('ENOENT')) return []
            throw new Error(listing.error ?? 'Could not list artifacts')
        }
        const entries = new Map((listing.entries ?? []).map(entry => [entry.name, entry]))
        const result = []
        for (const entry of entries.values()) {
            const name = entry.name
            if (entry.type !== 'file' || (only !== undefined && name !== only) || name.startsWith('.') || name.endsWith(sidecar)
                || /[\\/:]/.test(name)) continue
            let summary: string | undefined
            const marker = entries.get(name + sidecar)
            if (marker) {
                if (marker.type !== 'file') continue
                const meta = await files.readWorkspaceFile(machine, { cwd, path: name + sidecar, maxBytes: 65536 })
                if (!meta.success || !meta.content) continue
                let info
                try {
                    info = JSON.parse(Buffer.from(meta.content, 'base64').toString('utf8'))
                } catch {
                    // AGY may be replacing one sidecar while the picker is open.
                    continue
                }
                if (info?.userFacing !== true) continue
                if (typeof info.summary === 'string') summary = info.summary
            } else if (!media.test(name)) continue
            result.push({ name, path: path.join(cwd, name), summary, modified: entry.modified })
        }
        return result.sort((a, b) => (b.modified ?? 0) - (a.modified ?? 0) || a.name.localeCompare(b.name))
    }

    async function requirePublished(name: string) {
        if (!(await published(name)).length) throw new Error('Artifact not found')
    }

    return {
        directory: cwd,
        contains(file: string) { return path.relative(cwd, path.dirname(file)) === '' },
        list: () => published(),
        requirePublished,
        async read(name: string, maxBytes?: number) {
            await requirePublished(name)
            return files.readWorkspaceFile(machine, { cwd, path: name, ...(maxBytes !== undefined ? { maxBytes } : {}) })
        },
    }
}
