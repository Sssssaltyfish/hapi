import { Database } from 'bun:sqlite'
import { chmodSync } from 'node:fs'
import { join } from 'node:path'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { historyDeleteSchema, historyReportSchema, type HistoryReport } from '@hapi/protocol/historyMetrics'
import type { WebAppEnv } from '../middleware/auth'

const retentionMs = 30 * 24 * 60 * 60 * 1000
const maxSources = 32

// Open only on use. A missing or read-only telemetry store must never
// interfere with Hub startup, the session DB or ordinary history reads.
function withStore<T>(dataDir: string, operation: (db: Database, now: number) => T): T {
    const path = join(dataDir, 'history-metrics.db')
    const db = new Database(path, { create: true, readwrite: true, strict: true })
    try {
        chmodSync(path, 0o600)
        db.exec(`
            PRAGMA max_page_count=16384;
            CREATE TABLE IF NOT EXISTS history_metrics (
                namespace TEXT NOT NULL, user_id INTEGER NOT NULL, source TEXT NOT NULL,
                revision INTEGER NOT NULL, received_at INTEGER NOT NULL, report TEXT,
                PRIMARY KEY (namespace, user_id, source)
            );
            CREATE INDEX IF NOT EXISTS history_expiry ON history_metrics(received_at);
        `)
        return db.transaction(() => {
            const now = Date.now()
            db.query('DELETE FROM history_metrics WHERE received_at <= ?').run(now - retentionMs)
            return operation(db, now)
        }).immediate()
    } finally {
        db.close()
    }
}

export function createHistoryMetricsRoutes(dataDir: string): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()
    const path = '/history-metrics'
    app.use(path, bodyLimit({
        maxSize: 128 * 1024,
        onError: c => c.json({ error: 'Report too large' }, 413),
    }))

    app.get(path, c => {
        c.header('Cache-Control', 'private, no-store')
        try {
            const reports = withStore(dataDir, db => db.query<{ report: string }, [string, number]>(`
                SELECT report FROM history_metrics
                WHERE namespace = ? AND user_id = ? AND report IS NOT NULL
                ORDER BY received_at DESC
            `).all(c.get('namespace'), c.get('userId')).map(row => JSON.parse(row.report) as HistoryReport))
            return c.json({ reports })
        } catch {
            return c.json({ error: 'Metrics storage unavailable' }, 503)
        }
    })

    app.on(['PUT', 'DELETE'], path, async c => {
        const schema = c.req.method === 'PUT' ? historyReportSchema : historyDeleteSchema
        const input = await c.req.json().catch(error => {
            if (error instanceof SyntaxError) return null
            throw error
        })
        const parsed = schema.safeParse(input)
        if (!parsed.success) return c.json({ error: 'Invalid history metrics' }, 400)
        const { source, revision } = parsed.data
        const namespace = c.get('namespace')
        const userId = c.get('userId')
        const report = c.req.method === 'PUT' ? JSON.stringify(parsed.data) : null
        try {
            withStore(dataDir, (db, now) => {
                // Reports are cumulative. A clear stores a null snapshot at a
                // higher revision so a delayed retry cannot undo the clear.
                db.query(`
                    INSERT INTO history_metrics (namespace, user_id, source, revision, received_at, report)
                    VALUES (?, ?, ?, ?, ?, ?)
                    ON CONFLICT(namespace, user_id, source) DO UPDATE SET
                        revision = excluded.revision, received_at = excluded.received_at, report = excluded.report
                    WHERE excluded.revision > history_metrics.revision
                `).run(namespace, userId, source, revision, now, report)
                db.query(`
                    DELETE FROM history_metrics WHERE rowid IN (
                        SELECT rowid FROM history_metrics WHERE namespace = ? AND user_id = ?
                        ORDER BY received_at DESC, rowid DESC LIMIT -1 OFFSET ?
                    )
                `).run(namespace, userId, maxSources)
            })
            return c.json({ ok: true })
        } catch {
            return c.json({ error: 'Metrics storage unavailable' }, 503)
        }
    })
    return app
}
