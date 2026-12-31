import { useQuery } from '@tanstack/react-query'
import { isObject } from '@hapi/protocol'
import { useHappyChatContext } from '@/components/AssistantChat/context'
import { useTranslation } from '@/lib/use-translation'
import { recordHistoryMetric } from '@/lib/history-metrics'
import { historyNetwork } from '@/lib/history-network'
import type { ToolCallBlock } from '@/chat/types'
import type { ToolViewProps, ToolViewComponent } from './_all'

function validId(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && value !== '.' && value !== '..'
}

export function outputReference({ tool }: ToolCallBlock) {
    const result = tool.result
    if (tool.state !== 'completed' || !isObject(result) || !isObject(result.historyOutput)) return
    const command = tool.name === 'CodexBash' && result.type === 'exec_command_end'
    const ref = result.historyOutput
    if (ref.source === 'native' && validId(ref.itemId) && validId(ref.turnId)
        && tool.id === `native:${ref.itemId}` && (command || tool.name.startsWith('mcp__'))) {
        return { source: 'native', itemId: ref.itemId, turnId: ref.turnId } as const
    }
    if ((command || ref.kind === 'media') && ref.source === 'runner' && validId(ref.messageId) && typeof ref.revision === 'number'
        && Number.isSafeInteger(ref.revision) && ref.revision >= 0) {
        return { source: 'runner', messageId: ref.messageId, revision: ref.revision, media: ref.kind === 'media' } as const
    }
    return undefined
}

// Only mounted in an open dialog or expanded trace. A dialog owns its full
// result; the paged window and its byte budget keep just the preview.
export function DeferredToolResult({ reference, View, ...props }: ToolViewProps & {
    reference: NonNullable<ReturnType<typeof outputReference>>
    View: ToolViewComponent
}) {
    const { api, sessionId, metadata } = useHappyChatContext()
    const { t } = useTranslation()
    const native = metadata?.nativeCodex
    const { block } = props
    const { data, isError, refetch } = useQuery({
        queryKey: ['toolOutput', api.getConversationCacheScope().key, sessionId, block.tool.id, block.tool.name, reference],
        staleTime: Infinity,
        gcTime: 0,
        retry: false,
        queryFn: async ({ signal }) => {
            const started = performance.now()
            const group = historyNetwork.group
            try {
                let stdout: unknown
                let output: unknown
                if (reference.source === 'native' && native) {
                    const { itemId, turnId } = reference
                    const { entry } = await api.getCodexNativeItem(native.threadId, turnId, itemId, signal)
                    const { item } = entry
                    if (entry.turnId !== turnId || item.id !== itemId || item.historyOutput) throw new Error('Invalid tool output')
                    if (item.type === 'mcpToolCall' && block.tool.name === `mcp__${item.server}__${item.tool}` && isObject(item.result)) {
                        output = item.result
                    } else if (item.type === 'commandExecution' && block.tool.name === 'CodexBash') {
                        stdout = item.aggregatedOutput ?? item.aggregated_output ?? item.output ?? item.stdout
                    }
                } else if (reference.source === 'runner' && !native && sessionId) {
                    const response = await api.getMessageOutput(sessionId, reference.messageId, reference.revision, signal)
                    if (reference.media) {
                        if (isObject(response.result) && Array.isArray(response.result.content)) output = response.result
                    } else stdout = response.stdout
                }
                if (typeof stdout === 'string' && isObject(block.tool.result)) {
                    const { historyOutput: _, ...result } = block.tool.result
                    if ('output' in result) result.output = stdout
                    output = { ...result, stdout }
                }
                if (!output) throw new Error('Tool output unavailable')
                if (!signal.aborted) recordHistoryMetric('detail', group, performance.now() - started)
                return output
            } catch (error) {
                if (!signal.aborted) recordHistoryMetric('detailError', group, performance.now() - started)
                throw error
            }
        }
    })
    if (isError) return (
        <div role="alert" className="flex items-center gap-3 text-sm text-[var(--app-hint)]">
            {t('tool.outputUnavailable')}
            <button type="button" className="text-[var(--app-link)]" onClick={() => void refetch()}>{t('button.retry')}</button>
        </div>
    )
    if (data === undefined) return <span role="status" className="text-sm text-[var(--app-hint)]">{t('loading')}</span>
    return <View {...props} block={{ ...block, tool: { ...block.tool, result: data } }} />
}
