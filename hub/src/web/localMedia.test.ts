import { expect, test } from 'bun:test'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { localMediaReader } from './localMedia'

test.skipIf(process.platform !== 'linux')('only opens a matching host file and detects mutation during playback', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'media-range-'))
    const path = join(dir, 'clip')
    const endpoint = { namespace: 'test', id: 'local', endpoint: 'unix:///test' }
    const config = { ...endpoint, label: 'local', fileAccess: 'host' as const }
    const open = localMediaReader(JSON.stringify([endpoint]))
    try {
        await writeFile(path, '01234567')
        const metadata = { sizeBytes: 8, modifiedAtMs: Math.trunc((await stat(path)).mtimeMs) }
        expect(await open({ ...config, fileAccess: 'workspace' }, path, metadata)).toBeUndefined()
        expect(await open({ ...config, namespace: 'other' }, path, metadata)).toBeUndefined()
        expect(await open(config, path, { ...metadata, sizeBytes: 10 })).toBeUndefined()
        const legacy = await open(config, path, { modifiedAtMs: metadata.modifiedAtMs })
        expect(legacy?.size).toBe(8)
        legacy?.release?.()
        const source = await open(config, path, metadata)
        try {
            expect((await source!.read(2, 3)).toString()).toBe('234')
            await writeFile(path, 'modified!')
            await expect(source!.read(2, 3)).rejects.toThrow('changed')
        } finally {
            source?.release?.()
        }
    } finally {
        await rm(dir, { recursive: true })
    }
})
