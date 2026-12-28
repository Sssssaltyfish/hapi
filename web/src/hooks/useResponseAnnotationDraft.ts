import { useCallback, useLayoutEffect, useMemo, useRef } from 'react'
import { serializeComposerDraft, splitComposerDraft } from '@/lib/terminal-composer'

/** The original composer text remains the single persisted/send/retry payload. */
export function useResponseAnnotationDraft(
    text: string,
    writeText: (text: string) => void,
) {
    const latest = useRef(text)
    useLayoutEffect(() => { latest.current = text }, [text])
    const projected = useMemo(() => splitComposerDraft(text), [text])
    // Imperative editor writes precede the assistant-ui React snapshot. Keep
    // command dispatch and delayed clearing on the same original wire draft.
    const getText = useCallback(() => latest.current, [])
    const setBody = useCallback((body: string) => {
        const current = splitComposerDraft(latest.current)
        const next = serializeComposerDraft({ ...current, body })
        latest.current = next
        writeText(next)
    }, [writeText])
    const remove = useCallback((index: number) => {
        const current = splitComposerDraft(latest.current)
        const next = serializeComposerDraft({ ...current, annotations: current.annotations.filter((_, position) => position !== index) })
        latest.current = next
        writeText(next)
    }, [writeText])
    const setAnnotation = useCallback((index: number, annotation: string) => {
        const current = splitComposerDraft(latest.current)
        if (!current.annotations[index]) return
        const next = serializeComposerDraft({ ...current, annotations: current.annotations.map((entry, position) => {
            if (position !== index) return entry
            const { annotation: _previousNote, ...selection } = entry
            return annotation ? { ...selection, annotation } : selection
        }) })
        latest.current = next
        writeText(next)
    }, [writeText])
    const removeTerminal = useCallback((index: number) => {
        const current = splitComposerDraft(latest.current)
        current.terminals.splice(index, 1)
        latest.current = serializeComposerDraft(current)
        writeText(latest.current)
    }, [writeText])
    return { ...projected, getText, setBody, remove, setAnnotation, removeTerminal }
}
