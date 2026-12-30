import type { ApiClient } from '@/api/client'

type Visibility = 'visible' | 'hidden'

/** One reporter per handshake. The hub already registered the URL's visibility. */
export function createSseVisibilityReporter(
    api: Pick<ApiClient, 'setVisibility'>,
    subscriptionId: string,
    initial: Visibility,
    onMissing: () => void
) {
    const controller = new AbortController()
    let confirmed: Visibility | null = initial
    let desired = initial
    let pending = false
    let retry: ReturnType<typeof setTimeout> | undefined

    const stop = () => {
        controller.abort()
        clearTimeout(retry)
    }

    const flush = async () => {
        if (controller.signal.aborted || pending || retry !== undefined || desired === confirmed) return
        pending = true
        const visibility = desired
        try {
            await api.setVisibility({ subscriptionId, visibility }, controller.signal)
            confirmed = visibility
        } catch (error) {
            if (controller.signal.aborted) return
            if ((error as { status?: number } | null)?.status === 404) {
                stop()
                onMissing()
                return
            }
            // The hub may have applied the update before the response was lost.
            confirmed = null
            retry = setTimeout(() => {
                retry = undefined
                void flush()
            }, 2_000)
        } finally {
            pending = false
        }
        if (visibility !== desired) void flush()
    }

    return {
        report(visibility: Visibility) {
            desired = visibility
            void flush()
        },
        stop
    }
}
