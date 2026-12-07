import type { ApiClient } from './client'
import type { NativeSessionIdentity } from '@/codex-native/session-key'
import type { ListDirectoryResponse } from '@/types/api'

export function readSessionFile(api: ApiClient, sessionId: string, path: string, native?: NativeSessionIdentity | null) {
    return native
        ? api.readCodexNativeFile(native.endpointId, native.threadId, path)
        : api.readSessionFile(sessionId, path)
}

export async function listSessionDirectory(api: ApiClient, sessionId: string, path: string, native?: NativeSessionIdentity | null): Promise<ListDirectoryResponse> {
    if (!native) return api.listSessionDirectory(sessionId, path)
    const { entries } = await api.readCodexNativeDirectory(native.endpointId, native.threadId, path || '.')
    return {
        success: true,
        entries: entries.map(entry => ({
            name: entry.fileName,
            type: entry.isDirectory ? 'directory' : entry.isFile ? 'file' : 'other',
        })),
    }
}
