import type { ApiClient } from '@/api/client'
import type { NativeEndpoint } from '@/codex-native/types'
import type { Machine, MachineDirectoryEntry } from '@/types/api'

export type WorkspaceBrowserMachine = { id: string; label: string; roots?: readonly string[] }
export type WorkspaceBrowserSource = {
    key: string
    machines: readonly WorkspaceBrowserMachine[]
    isLoading: boolean
    rootConfigurationHelp?: boolean
    loadRoots?: (machineId: string) => Promise<{ roots: string[]; initialPath?: string }>
    listDirectory: (machineId: string, path: string, includeHidden: boolean) => Promise<{ success: boolean; entries?: MachineDirectoryEntry[]; error?: string; truncated?: boolean }>
    onDirectoryError?: () => void
}

export function runnerWorkspaceBrowserSource(api: ApiClient, machines: Machine[], isLoading: boolean, onDirectoryError?: () => void): WorkspaceBrowserSource {
    return {
        key: 'runner',
        machines: machines.map(machine => ({ id: machine.id, label: machine.metadata?.displayName || machine.metadata?.host || machine.id.slice(0, 8), roots: machine.metadata?.workspaceRoots ?? [] })),
        isLoading,
        rootConfigurationHelp: true,
        listDirectory: (machineId, path, includeHidden) => api.listMachineDirectory(machineId, path, { includeHidden }),
        onDirectoryError,
    }
}

export function nativeWorkspaceBrowserSource(api: ApiClient, endpoints: readonly NativeEndpoint[], isLoading: boolean): WorkspaceBrowserSource {
    return {
        key: 'codex-native',
        machines: endpoints.map(endpoint => ({ id: endpoint.id, label: endpoint.label })),
        isLoading,
        loadRoots: endpointId => api.getCodexNativeDirectoryRoots(endpointId),
        listDirectory: async (endpointId, path, includeHidden) => {
            const directory = await api.listCodexNativeDirectory(endpointId, path, includeHidden)
            return { success: true, entries: directory.entries.map(entry => ({ name: entry.fileName, type: 'directory' as const })), truncated: directory.truncated }
        },
    }
}
