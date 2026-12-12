import { createBrowserPreference } from './createBrowserPreference'

type ReasoningMode = 'collapsed' | 'streaming' | 'expanded'

const preference = createBrowserPreference<ReasoningMode>('hapi-reasoning-collapsed', 'streaming', raw => {
    if (raw === 'true' || raw === 'collapsed') return 'collapsed'
    if (raw === 'false' || raw === 'expanded') return 'expanded'
    return 'streaming'
})

export function useReasoningCollapse() {
    return { mode: preference.useValue(), setMode: preference.set }
}

export function useReasoningOpen(active: boolean) {
    const { mode } = useReasoningCollapse()
    return mode === 'expanded' || (mode === 'streaming' && active)
}
