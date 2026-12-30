import { useMemo, useSyncExternalStore } from 'react'
import { isAgyPtcToolName } from '@/chat/agyPtc'
import { getToolGroupActionKind } from '@/chat/toolGroups'
import type { ToolCallBlock } from '@/chat/types'
import { historyMetricsEpoch, recordToolMetric, subscribeHistoryMetrics, type ToolMetricKind } from '@/lib/history-metrics'
import { isCodexPatchTool } from './codexPatch'

function category(block: ToolCallBlock): ToolMetricKind {
    const name = block.tool.name
    if (isCodexPatchTool(name)) return 'patch'
    if (isAgyPtcToolName(name)) return 'ptc'
    if (/^(?:Run )?mcp_/i.test(name)) return 'mcp'
    return getToolGroupActionKind(block)
}

// Observe only until a clickable row first enters the viewport. Mounting
// outside the viewport or expanding its group alone is not a detail open.
const waiting = new Map<Element, () => void>()
let observer: IntersectionObserver | undefined

function unwatch(node: Element) {
    if (!waiting.delete(node)) return
    observer?.unobserve(node)
    if (!waiting.size) {
        observer?.disconnect()
        observer = undefined
        document.removeEventListener('visibilitychange', refresh)
    }
}

function refresh() {
    observer?.disconnect()
    if (!document.hidden) for (const node of waiting.keys()) observer?.observe(node)
}

function sample(kind: ToolMetricKind) {
    let seen = false
    let opened = false
    const visible = () => {
        if (!seen) recordToolMetric(kind, 'visible')
        seen = true
    }
    return {
        ref(node: HTMLDivElement | null) {
            if (!node || seen) return
            if (!observer) {
                observer = new IntersectionObserver((entries, source) => {
                    if (document.hidden || source !== observer) return
                    for (const entry of entries) {
                        if (entry.intersectionRatio <= 0) continue
                        waiting.get(entry.target)?.()
                        unwatch(entry.target)
                    }
                }, { threshold: 0.01 })
                document.addEventListener('visibilitychange', refresh)
            }
            waiting.set(node, visible)
            if (!document.hidden) observer.observe(node)
            return () => unwatch(node)
        },
        open() {
            if (opened) return
            visible() // Keyboard or tap may beat the observer callback.
            opened = true
            recordToolMetric(kind, 'open')
        },
    }
}

export function useToolMetrics(block: ToolCallBlock) {
    const epoch = useSyncExternalStore(subscribeHistoryMetrics, historyMetricsEpoch, () => 0)
    const kind = epoch && typeof IntersectionObserver !== 'undefined' ? category(block) : null
    return useMemo(() => kind ? sample(kind) : null, [epoch, kind, block.id])
}
