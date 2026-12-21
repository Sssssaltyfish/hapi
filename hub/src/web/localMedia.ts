import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { isAbsolute, join, win32 } from 'node:path'
import { z } from 'zod'
import type { NativeEndpointConfig } from '../codexNative/registry'

export type MediaBytes = {
    size: number
    read(offset: number, length: number): Promise<Uint8Array<ArrayBuffer>>
    release?: () => void
    descriptor?: number
}

// Only an administrator can assert that a specific daemon shares the Hub's
// filesystem. Never infer this from a path, a browser request or a relay name.
const localEndpoints = z.array(z.object({
    namespace: z.string().min(1),
    id: z.string().min(1),
    endpoint: z.string().min(1),
    drives: z.record(z.string().regex(/^[A-Z]$/), z.string().refine(isAbsolute)).optional(),
}).strict())

export function localMediaReader(value = process.env.HAPI_MEDIA_LOCAL_ENDPOINTS) {
    const endpoints = localEndpoints.parse(JSON.parse(value || '[]'))
    return async function openLocal(
        config: NativeEndpointConfig,
        path: string,
        metadata: Record<string, unknown>
    ): Promise<MediaBytes | undefined> {
        if (config.fileAccess !== 'host' || metadata.isSymlink) return
        const mapping = endpoints.find(entry => entry.namespace === config.namespace &&
            entry.id === config.id && entry.endpoint === config.endpoint)
        if (!mapping || process.platform !== 'linux') return
        let local = path
        if (mapping.drives) {
            if (!/^[A-Za-z]:[\\/]/.test(path) || win32.normalize(path) !== path) return
            const root = mapping.drives[path[0].toUpperCase()]
            const parts = path.slice(3).split('\\')
            if (!root || parts.some(part => !part || part === '..' || part === '.' || part.includes(':'))) return
            local = join(root, ...parts)
        }
        if (!isAbsolute(local) || /^\/(?:proc|sys|dev)(?:\/|$)/.test(local)) return
        const file = await open(local, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW).catch(() => null)
        if (!file) return
        let owned = false
        try {
            const stat = await file.stat()
            // Check the opened descriptor, including intermediate symlinks and
            // DrvFS redirects, before handing out bytes or a decoder handle.
            // Older Unix daemons omit sizeBytes. On a shared Linux filesystem
            // the opened file supplies it. Require both checks across a drive map.
            if (!stat.isFile() || !Number.isSafeInteger(stat.size) ||
                ((mapping.drives || metadata.sizeBytes !== undefined) && stat.size !== metadata.sizeBytes) ||
                Math.trunc(stat.mtimeMs) !== metadata.modifiedAtMs ||
                await realpath('/proc/self/fd/' + file.fd) !== local) return
            owned = true
            return {
                size: stat.size,
                descriptor: file.fd,
                async read(offset, length) {
                    const bytes = Buffer.allocUnsafe(length)
                    for (let n = 0; n < length;) {
                        const result = await file.read(bytes, n, length - n, offset + n)
                        if (!result.bytesRead) throw new Error('Media changed during read')
                        n += result.bytesRead
                    }
                    const current = await file.stat()
                    if (current.size !== stat.size || current.mtimeMs !== stat.mtimeMs) throw new Error('Media changed during read')
                    return bytes
                },
                release: () => { void file.close().catch(() => {}) }
            }
        } catch {
            return
        } finally {
            if (!owned) await file.close()
        }
    }
}
