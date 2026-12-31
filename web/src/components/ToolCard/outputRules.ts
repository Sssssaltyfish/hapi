import { createBrowserPreference } from '@/hooks/createBrowserPreference'
import { resolveToolNameAlias } from './toolNameAliases'

// One exact name per line, after alias resolution. Only unwrap known result
// envelopes. In particular, never parse arbitrary terminal output as JSON.
export const defaultOutputRules = `CodexBash = .stdout // .output
Bash = .stdout // .output.stdout // .output // .content[].text
Read = .file.content // .output // .content[].text // .content
NotebookRead = .file.content // .output // .content[].text
Grep = .output // .content[].text // .content
Glob = .output // .content[].text // .content
LS = .output // .content[].text // .content
ToolSearch = .[].tool_name
AgyPTC = .output // .content[].text // .structuredContent
mcp__fastctx__run = .structuredContent.stdout // .content[].text // .stdout
mcp__fastctx__inspect_local_file = .structuredContent.files[].text // .content[0].text | fromjson | .structuredContent.files[].text // .content[].text
mcp__fastctx__glob = .structuredContent.paths // .structuredContent // .content[].text
mcp__fastctx__grep = .structuredContent.matches // .structuredContent // .content[].text
mcp__fastctx__replace = .structuredContent // .content[].text
mcp__cua_repl__js = .content[].text
mcp__node_repl__js = .content[].text`

// Small, read-only jq-style subset. [] projects a list of strings into
// lines. A missing property in any element rejects the whole projection.
const path = /^\.(?:[\w-]+|\[\d*\])(?:\[\d*\]|\.[\w-]+)*$/
type Rules = Map<string, string[][]>

export function parseOutputRules(source: string): Rules | null {
    if (source.length > 16384) return null
    const rules: Rules = new Map()
    for (const line of source.split('\n')) {
        if (!line.trim()) continue
        const [key, expr, extra] = line.split('=')
        const name = key.trim()
        if (!name || !expr || extra !== undefined || rules.has(name)) return null
        const choices = expr.split('//').map(choice => choice.split('|').map(step => step.trim()))
        for (const steps of choices) {
            if (steps.length > 8 || steps.some(step => step !== 'fromjson'
                && (!path.test(step) || step.split('[]').length > 2))) return null
        }
        rules.set(name, choices)
    }
    return rules
}

export const outputRules = createBrowserPreference<string>('hapi-tool-output-rules', defaultOutputRules,
    raw => raw ?? defaultOutputRules)

function select(value: unknown, step: string): unknown {
    if (step === 'fromjson') {
        if (typeof value !== 'string') return
        try { return JSON.parse(value) } catch { return }
    }
    let values = [value]
    let project = false
    for (const [token] of step.matchAll(/[\w-]+|\[\d*\]/g)) {
        if (token === '[]') {
            if (project || !Array.isArray(values[0]) || !values[0].length) return
            values = values[0]
            project = true
        } else {
            const key = token.startsWith('[') ? token.slice(1, -1) : token
            values = values.map(item => item && typeof item === 'object' && Object.hasOwn(item, key)
                ? (item as Record<string, unknown>)[key] : undefined)
        }
    }
    if (!project) return values[0]
    return values.every(item => typeof item === 'string') ? values.join('\n') : undefined
}

let cached: { source: string; rules: Rules } | undefined
export function selectToolOutput(name: string, result: unknown, source: string): unknown {
    if (cached?.source !== source) cached = { source, rules: parseOutputRules(source) ?? new Map() }
    const canonical = name === 'read' ? 'Read' : resolveToolNameAlias(name)
    const choices = cached.rules.get(name) ?? cached.rules.get(canonical)
    if (!choices) return
    for (const steps of choices) {
        const value = steps.reduce<unknown>(select, result)
        if (value != null && value !== result && value !== '') return value
    }
    return undefined
}
