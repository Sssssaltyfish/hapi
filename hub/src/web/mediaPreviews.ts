import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { MEDIA_CHUNK_BYTES } from '@hapi/protocol/apiTypes'
import type { MediaBytes } from './localMedia'

const execute = promisify(execFile)
const MiB = 1024 * 1024
const imageTypes = new Set(['image/jpeg', 'image/png', 'image/webp'])
const widths = new Set(['768', '1280', '1920'])

export function mediaVariant(mime: string, preview?: string) {
    if (preview === 'poster' && mime.startsWith('video/')) return preview
    if (preview && widths.has(preview) && imageTypes.has(mime)) return preview
    return undefined
}

async function thumbnail(source: MediaBytes, width: number) {
    if (source.size < 96 * 1024 || source.size > 24 * MiB) return
    const input = Buffer.allocUnsafe(source.size)
    for (let pos = 0; pos < source.size; pos += MEDIA_CHUNK_BYTES) {
        const len = Math.min(MEDIA_CHUNK_BYTES, source.size - pos)
        const bytes = await source.read(pos, len)
        if (bytes.length !== len) throw new Error('Incomplete image')
        input.set(bytes, pos)
    }
    const image = new Bun.Image(input, { maxPixels: 40_000_000 })
    const info = await image.metadata()
    if (info.width <= width || !['jpeg', 'png', 'webp'].includes(info.format)) return
    // Preserve animation, and avoid introducing JPEG-like artifacts into diagrams.
    if (info.format === 'png' && input.includes('acTL')) return
    if (info.format === 'webp' && input.includes('ANIM')) return
    const bytes = await image.resize(width, width * 4, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: info.format === 'png' ? 92 : 84 }).bytes()
    return bytes.byteLength < input.byteLength ? new Uint8Array(bytes) : undefined
}

async function poster(source: MediaBytes) {
    const ffmpeg = process.env.HAPI_MEDIA_FFMPEG
    if (!ffmpeg || source.descriptor === undefined) return
    // Only decode a pinned, seekable descriptor. Do not let playlist demuxers
    // fetch files or URLs referenced by an untrusted movie.
    const { stdout } = await execute(ffmpeg, [
        '-nostdin', '-v', 'error', '-protocol_whitelist', 'file', '-format_whitelist', 'mov,matroska,webm',
        '-threads', '1', '-max_pixels', '36000000', '-max_alloc', '134217728',
        '-i', '/proc/' + process.pid + '/fd/' + source.descriptor,
        '-map', '0:v:0', '-frames:v', '1', '-an', '-sn', '-dn', '-filter_threads', '1',
        '-vf', 'scale=768:768:force_original_aspect_ratio=decrease', '-threads', '1',
        '-c:v', 'libwebp', '-quality', '78', '-f', 'image2pipe', 'pipe:1'
    ], { encoding: 'buffer', timeout: 6000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024, windowsHide: true })
    return stdout.length ? stdout : undefined
}

type Bytes = Uint8Array<ArrayBuffer>

/** Scoped to one Hub. Keys include the authorized ticket and file version.
 * Callers must still check access and metadata before every lookup. */
export class MediaPreviews {
    private ready = new Map<string, Bytes>()
    private pending = new Map<string, Promise<Bytes | undefined>>()
    private size = 0
    private workers = 0
    private waiting: Array<() => void> = []

    private get(key: string) {
        const hit = this.ready.get(key)
        if (hit) {
            this.ready.delete(key)
            this.ready.set(key, hit)
        }
        return hit
    }

    private put(key: string, bytes: Bytes) {
        if (this.ready.has(key) || bytes.byteLength > 4 * MiB) return
        this.ready.set(key, bytes)
        this.size += bytes.byteLength
        while (this.size > 32 * MiB || this.ready.size > 256) {
            const [first, value] = this.ready.entries().next().value!
            this.ready.delete(first)
            this.size -= value.byteLength
        }
    }

    async block(source: MediaBytes, key: string, offset: number, length: number) {
        const id = key + ':' + offset + ':' + length
        const hit = this.get(id)
        if (hit) return hit.slice()
        const bytes = await source.read(offset, length)
        if (bytes.length === length) this.put(id, new Uint8Array(bytes))
        return bytes
    }

    async preview(source: MediaBytes, key: string, variant: string, signal: AbortSignal) {
        const id = key + ':' + variant
        const hit = this.get(id) ?? this.pending.get(id)
        if (hit) return hit
        if (this.waiting.length >= 16 || signal.aborted) return
        const work = this.render(source, variant, signal)
        this.pending.set(id, work)
        try {
            const bytes = await work
            if (bytes) this.put(id, bytes)
            return bytes
        } finally {
            this.pending.delete(id)
        }
    }

    private async render(source: MediaBytes, variant: string, signal: AbortSignal) {
        if (this.workers >= 2) await new Promise<void>(resolve => this.waiting.push(resolve))
        else this.workers++
        try {
            if (signal.aborted) return
            return await (variant === 'poster' ? poster(source) : thumbnail(source, Number(variant)))
        } catch {
            // Unsupported codecs and malformed inputs leave the original available.
            return
        } finally {
            const next = this.waiting.shift()
            if (next) next()
            else this.workers--
        }
    }
}
