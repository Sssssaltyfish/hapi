import { Database } from 'bun:sqlite'
import { expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import type { WebAppEnv } from '../middleware/auth'
import { createHistoryMetricsRoutes } from './historyMetrics'

it('keeps authenticated cumulative snapshots isolated, idempotent and clearable across restarts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hapi-metrics-'))
    const client = (namespace: string, userId: number) => {
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', namespace)
            c.set('userId', userId)
            await next()
        })
        app.route('/api', createHistoryMetricsRoutes(dir))
        return async (method = 'GET', data?: unknown) => app.request('/api/history-metrics', {
            method, body: JSON.stringify(data), headers: { 'content-type': 'application/json' },
        })
    }
    const request = client('a', 1)
    const source = crypto.randomUUID()
    const report = { source, revision: 2, version: 1, first: 1, last: 2, counters: { 'fast.hit': { count: 4 } } }
    try {
        expect((await request('PUT', { ...report, counters: { url: { count: 2 } } })).status).toBe(400)
        expect((await request('PUT', 'x'.repeat(128 * 1024))).status).toBe(413)
        expect((await request('PUT', report)).status).toBe(200)
        await request('PUT', { ...report, counters: {} })
        await request('DELETE', { source, revision: 1 })
        expect(await (await client('a', 1)()).json()).toEqual({ reports: [report] })
        expect(await (await client('a', 2)()).json()).toEqual({ reports: [] })
        expect(await (await client('b', 1)()).json()).toEqual({ reports: [] })
        expect((await request('DELETE', { source, revision: 3 })).status).toBe(200)
        await request('PUT', report)
        expect(await (await request()).json()).toEqual({ reports: [] })
        expect((await request('PUT', { ...report, revision: 4 })).status).toBe(200)
        const db = new Database(join(dir, 'history-metrics.db'))
        try {
            db.exec('UPDATE history_metrics SET received_at = 1')
            expect(await (await request()).json()).toEqual({ reports: [] })
            expect(db.query('SELECT 1 FROM history_metrics').get()).toBeNull()
        } finally {
            db.close()
        }
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
})
