import { Database } from 'bun:sqlite'
import { readFile, stat } from 'node:fs/promises'
import { posix, win32 } from 'node:path'
import type { NativeConnection, NativeRecord } from './transport'
import { record, text } from './transport'

const maxBytes = 8 * 1024 * 1024
const keys = ['local-projects', 'remote-projects', 'thread-project-assignments', 'thread-workspace-root-hints',
    'projectless-thread-ids', 'app-server-project-id-by-legacy-project-id-by-host', 'electron-persisted-atom-state']
// Only deletion flags participate in project selection. Other Desktop preferences stay on the device.
const query = `SELECT key, CASE key WHEN 'electron-persisted-atom-state' THEN
    (SELECT json_group_object(j.key, json('true')) FROM json_each(settings.value) j
        WHERE j.key GLOB 'codex-writing-block-deleted-thread-v1:*' AND j.type = 'true')
    ELSE value END AS value FROM settings WHERE scope = 'global' AND key IN (${keys.map(key => `'${key}'`).join(',')})`

function projectState(value: unknown): NativeRecord {
    const state = record(value)
    return Object.fromEntries(keys.filter(key => key in state).map(key => [key, key === 'electron-persisted-atom-state'
        ? Object.fromEntries(Object.entries(record(state[key])).filter(([name, flag]) => name.startsWith('codex-writing-block-deleted-thread-v1:') && flag === true))
        : state[key]]))
}

/** An explicit Hub-side path remains usable for installations with a mounted Desktop profile. */
export async function mountedDesktopState(path: string, deadline: number): Promise<NativeRecord> {
    const sqlite = path.replace(/\.json$/, '.sqlite')
    if (sqlite.endsWith('.sqlite')) {
        const present = await stat(sqlite).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error
        })
        if (present) {
            const db = new Database(sqlite, { readonly: true })
            try {
                const rows = db.query<{ key: string; value: string }, []>(query).all()
                return Object.fromEntries(rows.map(row => [row.key, JSON.parse(row.value)]))
            } finally { db.close() }
        }
    }
    if ((await stat(path)).size > maxBytes) throw new Error('Desktop state too large')
    return projectState(JSON.parse(await readFile(path, { encoding: 'utf8', signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())) })))
}

export async function daemonDesktopState(client: NativeConnection, deadline: number): Promise<NativeRecord> {
    const home = text(client.initialization.codexHome)
    if (!home) throw new Error('Missing Codex home')
    const paths = client.initialization.platformFamily === 'windows' || win32.isAbsolute(home) && !posix.isAbsolute(home) ? win32 : posix
    const sqlite = paths.join(home, '.codex-global-state.sqlite')
    // SQLite must be queried on the owner so its live WAL is part of the read.
    // readDirectory distinguishes an absent SQLite file from an unreadable one.
    const listing = record(await client.request('fs/readDirectory', { path: home }))
    const names = Array.isArray(listing.entries) ? listing.entries.map(entry => record(entry).fileName) : []
    if (names.includes(paths.basename(sqlite))) {
        const sql = `SELECT json_group_object(key,json(value)) AS state FROM (${query})`
        const node = "const db=new (require('node:sqlite').DatabaseSync)(process.argv[1],{readOnly:true});" +
            "process.stdout.write(db.prepare(process.argv[2]).get().state);db.close()"
        for (const command of [['sqlite3', '-readonly', sqlite, sql], ['node', '-e', node, sqlite, sql]]) {
            if (Date.now() >= deadline) break
            try {
                const result = record(await client.request('command/exec', { command, cwd: home,
                    timeoutMs: deadline - Date.now(), outputBytesCap: maxBytes,
                    sandboxPolicy: { type: 'readOnly', networkAccess: false },
                }))
                if (result.exitCode === 0 && typeof result.stdout === 'string') return record(JSON.parse(result.stdout))
            } catch { /* The next reader may be available on this machine. */ }
        }
        throw new Error('Desktop project metadata unavailable')
    }
    if (!names.includes('.codex-global-state.json')) return {}
    const path = paths.join(home, '.codex-global-state.json')
    const meta = record(await client.request('fs/getMetadata', { path }))
    if (!meta.isFile || Number(meta.sizeBytes ?? meta.size) > maxBytes) throw new Error('Invalid Desktop state file')
    const file = record(await client.request('fs/readFile', { path }))
    if (typeof file.dataBase64 !== 'string' || Buffer.byteLength(file.dataBase64, 'base64') > maxBytes) throw new Error('Invalid Desktop state')
    return projectState(JSON.parse(Buffer.from(file.dataBase64, 'base64').toString('utf8')))
}
