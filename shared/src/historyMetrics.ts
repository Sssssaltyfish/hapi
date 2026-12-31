import { z } from 'zod'

const events = [
    'hit', 'prefetchHit', 'prefetchJoin', 'join', 'miss', 'prefetch', 'unused', 'cancel', 'busy',
    'failure', 'tailStart', 'tailTake', 'tailDrop', 'detail', 'detailError', 'competing',
    'foreground', 'admitted', 'windowHit', 'windowMiss', 'boundary',
    'headers', 'body', 'wire',
    'under2Mbps', '2to8Mbps', '8to32Mbps', 'over32Mbps',
] as const
const groups = ['unknown', 'fast', 'latency', 'transfer', 'slow'] as const
export type HistoryMetric = typeof events[number]
export type HistoryClass = typeof groups[number]

const tools = ['read', 'search', 'command', 'mutation', 'web', 'other', 'patch', 'mcp', 'ptc'] as const
export type ToolMetricKind = typeof tools[number]
export type ToolEvent = 'visible' | 'open'
export const allGroups = [...groups, ...tools] as const
export const allEvents = [...events, 'visible', 'open'] as const

// Non-cumulative histograms. The final bin includes all values above the last boundary.
export const msUpper = [0, 10, 25, 50, 75, 100, 150, 200, 300, 450, 600, 800, 1000, 1500, 2000, 2500, 4000, 8000, 15000]
export const bytesUpper = [0, 4, 16, 32, 64, 128, 256, 512, 1024, 2048, 4096].map(kib => kib * 1024)

const keys = new Set<string>([
    ...groups.flatMap(group => events.map(event => group + '.' + event)),
    ...tools.flatMap(kind => [kind + '.visible', kind + '.open']),
])
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const histogram = (upper: number[]) => z.object({
    sum: z.number().nonnegative().max(Number.MAX_SAFE_INTEGER),
    bins: z.array(count).length(upper.length + 1),
}).strict()
const counter = z.object({
    count,
    ms: histogram(msUpper).optional(),
    bytes: histogram(bytesUpper).optional(),
}).strict().refine(row => [row.ms, row.bytes].every(sample =>
    !sample || sample.bins.reduce((sum, value) => sum + value, 0) <= row.count))

// Each source is a random per-browser, per-account statistics stream. The
// monotonically increasing revision applies to replacements and clears alike.
export const historyDeleteSchema = z.object({
    source: z.string().uuid(),
    revision: count.positive(),
}).strict()
export const historyReportSchema = historyDeleteSchema.extend({
    version: z.literal(1),
    first: count.positive(),
    last: count.positive(),
    counters: z.record(z.string().refine(key => keys.has(key)), counter),
}).strict().refine(report => report.first <= report.last)
export type HistoryDelete = z.infer<typeof historyDeleteSchema>
export type HistoryReport = z.infer<typeof historyReportSchema>
