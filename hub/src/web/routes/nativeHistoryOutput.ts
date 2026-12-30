import { record, type NativeRecord } from '../../codexNative/transport'
import { historyPreview } from './historyOutput'

function previewFastCtx(item: NativeRecord): NativeRecord | undefined {
    if (item.server !== 'fastctx') return
    const result = record(item.result)
    const structured = record(result.structuredContent)
    if (item.tool === 'run') {
        if (structured.exitCode !== 0 || structured.timedOut || typeof structured.stdout !== 'string') return
        const stdout = historyPreview(structured.stdout)
        if (stdout !== structured.stdout) return { ...result, structuredContent: { ...structured, stdout } }
    }
    if (item.tool !== 'inspect_local_file') return
    // Only plain-text reads. Leave mixed media, errors and unrelated MCP
    // protocols (including PTC) intact even if they expose a text field.
    const content = Array.isArray(result.content) ? result.content : []
    const files = Array.isArray(structured.files) ? structured.files : []
    if (content.some(part => record(part).type !== 'text') || files.some(file => record(file).error)) return
    let changed = false
    const excerpt = (row: NativeRecord) => {
        if (typeof row.text !== 'string') return row
        const text = historyPreview(row.text)
        if (text === row.text) return row
        changed = true
        return { ...row, text }
    }
    const preview = {
        ...result,
        ...(content.length ? { content: content.map(excerpt) } : {}),
        ...(files.length ? { structuredContent: { ...structured, files: files.map(excerpt) } } : {}),
    }
    return changed ? preview : undefined
}

// Shape the HTTP response only. Concurrent list readers share the same RPC.
export function previewNativeOutput(entry: NativeRecord): NativeRecord {
    const item = record(entry.item)
    const { turnId } = entry
    const { id, status } = item
    if (item.type !== 'commandExecution' && item.type !== 'mcpToolCall') return entry
    if (typeof id !== 'string' || !id || id === '.' || id === '..' || id.length > 500 ||
        typeof turnId !== 'string' || !turnId || turnId.length > 500) return entry
    const state = typeof status === 'string' ? status : record(status).type
    const exit = item.exitCode ?? item.exit_code
    if (state ? state !== 'completed' : item.type !== 'commandExecution' || exit !== 0) return entry
    if ((exit != null && exit !== 0) || item.error || item.success === false || record(item.result).isError) return entry

    const historyOutput = { source: 'native', turnId, itemId: id }
    if (item.type === 'mcpToolCall') {
        const result = previewFastCtx(item)
        return result ? { ...entry, item: { ...item, historyOutput, result } } : entry
    }

    let preview: NativeRecord | undefined
    for (const key of ['aggregatedOutput', 'aggregated_output', 'output', 'stdout']) {
        const value = item[key]
        if (typeof value !== 'string') continue
        const excerpt = historyPreview(value)
        if (excerpt === value) continue
        preview ??= { ...item, historyOutput }
        preview[key] = excerpt
    }
    return preview ? { ...entry, item: preview } : entry
}
