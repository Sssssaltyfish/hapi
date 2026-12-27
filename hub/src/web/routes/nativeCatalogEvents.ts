import type { Context } from 'hono'
import type { WebAppEnv } from '../middleware/auth'
import type { NativeService } from '../../codexNative/service'
import type { NativeEvent } from '../../codexNative/transport'
import { nativeEventResponse } from './codexNativeStream'

export function nativeCatalogEventResponse(
    c: Context<WebAppEnv>,
    service: NativeService,
    observe: (event: NativeEvent) => Promise<void>,
    subscribeLocal: (listener: (event: NativeEvent) => void) => () => void,
    connected?: (signal: AbortSignal) => Promise<unknown>,
): Response {
    return nativeEventResponse(c, {
        kind: 'catalog',
        subscribe: listener => service.subscribeCatalog(listener, { observe, connected }),
        subscribeLocal,
    })
}
