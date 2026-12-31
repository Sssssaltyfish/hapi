import { useCallback, useEffect, useMemo, useReducer, useState } from 'react'
import type { ApiClient } from '@/api/client'
import { historyNetwork } from '@/lib/history-network'
import { parseCodexNativeSessionId, type NativeSessionIdentity } from '@/codex-native/session-key'

type MediaAddress = { url: string; expiresAt?: number; size?: number; modified?: number }
type LoadMedia = (signal: AbortSignal) => Promise<Blob | MediaAddress>
type MediaResult = { address: MediaAddress; error?: undefined } | { address?: undefined; error: string }
type MediaSource = { path: string; mimeType: string; publishedArtifact?: true } | { generatedImageId: string }

const MAX_MEDIA_ADDRESSES = 256
const recentMediaAddresses = new Map<string, MediaAddress>()

export function mediaSourceCacheKey(api: ApiClient, sessionId: string, source: MediaSource, nativeMetadata?: NativeSessionIdentity | null) {
    const scope = api.getConversationCacheScope?.()
    if (!scope) return undefined
    const native = parseCodexNativeSessionId(sessionId) ?? nativeMetadata
    return JSON.stringify([scope.key, sessionId, native?.endpointId, native?.threadId, source])
}

function rememberMediaAddress(key: string, address: MediaAddress) {
    const now = Date.now()
    if (address.expiresAt === undefined || address.expiresAt <= now) return
    recentMediaAddresses.delete(key)
    recentMediaAddresses.set(key, address)
    if (recentMediaAddresses.size > MAX_MEDIA_ADDRESSES) {
        const oldest = recentMediaAddresses.keys().next().value
        if (oldest !== undefined) recentMediaAddresses.delete(oldest)
    }
}

type TicketRequest = { controller: AbortController; result: ReturnType<LoadMedia>; users: number }
const pending = new Map<string, TicketRequest>()

function requestMedia(load: LoadMedia, key: string | undefined, signal: AbortSignal) {
    if (!key) return load(signal)
    let request = pending.get(key)
    if (!request) {
        const controller = new AbortController()
        const result = load(controller.signal).finally(() => {
            if (pending.get(key)?.controller === controller) pending.delete(key)
        })
        request = { controller, result, users: 0 }
        pending.set(key, request)
    }
    request.users++
    const release = () => {
        if (--request.users || pending.get(key) !== request) return
        pending.delete(key)
        request.controller.abort()
    }
    signal.addEventListener('abort', release, { once: true })
    return request.result.finally(() => signal.removeEventListener('abort', release))
}

export function useMediaSource(load: LoadMedia | null, cacheKey?: string, defer = false) {
    const [revision, renew] = useReducer((value: number) => value + 1, 0)
    const [state, setState] = useState<{ load: LoadMedia; cacheKey?: string; revision: number; result: MediaResult }>()
    // The browser still owns the media bytes. Reuse an unexpired address immediately
    // while asking the Hub to check authorization and the current file version.
    const cached = useMemo(() => {
        const address = cacheKey ? recentMediaAddresses.get(cacheKey) : undefined
        return address?.expiresAt !== undefined && address.expiresAt > Date.now() ? address : undefined
    }, [cacheKey])

    const [placeholder, observe] = useState<HTMLElement | null>(null)
    const [near, setNear] = useState(false)
    const enabled = !defer || !!cached || near || typeof IntersectionObserver === 'undefined'
    useEffect(() => {
        if (!placeholder || !defer || typeof IntersectionObserver === 'undefined') return
        const observer = new IntersectionObserver(([entry]) => setNear(entry.isIntersecting), { rootMargin: historyNetwork.depth >= 2 ? '320px' : '0px' })
        observer.observe(placeholder)
        return () => observer.disconnect()
    }, [placeholder, defer])

    useEffect(() => {
        if (!load || !enabled) return
        const controller = new AbortController()
        let objectUrl: string | undefined
        const resolve = async () => {
            try {
                const source = await requestMedia(load, cacheKey, controller.signal)
                if (controller.signal.aborted) return
                const address = source instanceof Blob
                    ? { url: objectUrl = URL.createObjectURL(source) }
                    : source
                if (cacheKey && !objectUrl) rememberMediaAddress(cacheKey, address)
                setState({ load, cacheKey, revision, result: { address } })
            } catch (error) {
                if (controller.signal.aborted) return
                if (cacheKey) recentMediaAddresses.delete(cacheKey)
                setState({ load, cacheKey, revision, result: { error: error instanceof Error ? error.message : String(error) } })
            }
        }
        void resolve()
        return () => {
            controller.abort()
            if (objectUrl) URL.revokeObjectURL(objectUrl)
        }
    }, [load, cacheKey, revision, enabled])

    // Keep the player mounted during ticket renewal so it can restore playback.
    const current = state?.load === load && state?.cacheKey === cacheKey ? state : undefined
    const result = current?.result
    const address = result ? result.address : load ? cached : undefined
    return {
        observe,
        url: address?.url,
        size: address?.size,
        modified: address?.modified,
        error: result?.error,
        retry: renew,
        isFetching: !!load && current?.revision !== revision,
        sourceRevision: current?.revision ?? (address ? 0 : undefined),
        onPlaybackError() {
            if (!address || (current?.revision ?? 0) !== revision) return false
            // A cached URL may fail before background validation reissues a
            // lost ticket under that same URL. Retry it once with a new revision.
            if (!(cached && revision === 0) && (address.expiresAt === undefined || Date.now() < address.expiresAt)) return false
            renew()
            return true
        },
    }
}

export function useSessionMediaSource(
    api: ApiClient | null | undefined,
    sessionId: string,
    path: string,
    mimeType: string | null,
    native?: NativeSessionIdentity | null,
    publishedArtifact = false,
    defer = false,
) {
    const source = useMemo(() => path && mimeType
        ? { path, mimeType, ...(publishedArtifact && { publishedArtifact: true as const }) }
        : null, [path, mimeType, publishedArtifact])
    const load = useCallback((signal: AbortSignal) => api!.createSessionMediaUrl(sessionId, source!, signal),
        [api, sessionId, source])
    const cacheKey = api && source ? mediaSourceCacheKey(api, sessionId, source, native) : undefined
    return useMediaSource(api && source ? load : null, cacheKey, defer)
}
