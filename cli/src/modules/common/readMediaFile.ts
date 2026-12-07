import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { MEDIA_CHUNK_BYTES, type ReadMediaRequest, type ReadMediaResponse } from '@hapi/protocol/apiTypes'
import { rpcError } from './rpcResponses'

type MediaRange = ReadMediaRequest['range']

export function validMediaRange(range: MediaRange): boolean {
    return range === undefined || (range !== null && Number.isSafeInteger(range.offset) && range.offset >= 0 &&
        Number.isInteger(range.length) && range.length >= 1 && range.length <= MEDIA_CHUNK_BYTES)
}

export async function readMediaFile(path: string, range: MediaRange): Promise<ReadMediaResponse> {
    const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
    try {
        const info = await handle.stat()
        if (!info.isFile()) return rpcError('Path is not a regular file')
        const { size } = info
        const version = `${info.dev}:${info.ino}:${size}:${info.mtimeMs}:${info.ctimeMs}`
        if (!range) return { success: true, size, version, modified: info.mtimeMs }
        if (range.version !== version || range.offset > size - range.length) return rpcError('Media file changed')

        const bytes = Buffer.allocUnsafe(range.length)
        for (let offset = 0; offset < bytes.length;) {
            const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, range.offset + offset)
            if (!bytesRead) return rpcError('Media file changed while reading')
            offset += bytesRead
        }
        const current = await handle.stat()
        if (current.size !== size || current.mtimeMs !== info.mtimeMs || current.ctimeMs !== info.ctimeMs) {
            return rpcError('Media file changed while reading')
        }
        return { success: true, size, version, content: bytes.toString('base64') }
    } finally {
        await handle.close()
    }
}
