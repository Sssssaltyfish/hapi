import { hostname } from 'node:os'
import axios from 'axios'
import { z } from 'zod'
import { buildMachineMetadata } from '@/agent/sessionFactory'
import { ApiClient } from '@/api/api'
import { buildHubRequestHeaders } from '@/api/hubExtraHeaders'
import { configuration } from '@/configuration'
import { authAndSetupMachineIfNeeded } from '@/ui/auth'
import { startDesktopRelay } from './desktopRelay'

export async function desktopIdentity() {
    const identity = await authAndSetupMachineIfNeeded()
    const api = await ApiClient.create()
    await api.getOrCreateMachine({ machineId: identity.machineId, metadata: buildMachineMetadata() })
    return identity
}

type Identity = Awaited<ReturnType<typeof desktopIdentity>>

export function connectDesktopRelay(identity: Identity, endpoint: string, signal: AbortSignal) {
    return startDesktopRelay({ ...identity, endpoint, signal, label: hostname() })
}

const responseSchema = z.object({ sessionId: z.string().min(1), visible: z.boolean().optional() })

async function desktopAction(identity: Identity, action: 'attach' | 'detach', params: Record<string, string>, signal?: AbortSignal) {
    try {
        const response = await axios.post(`${configuration.apiUrl}/cli/codex-desktop/${action}`, {
            machineId: identity.machineId, ...params
        }, {
            headers: buildHubRequestHeaders({ Authorization: `Bearer ${identity.token}` }),
            timeout: 20_000, signal
        })
        return responseSchema.parse(response.data)
    } catch (error) {
        if (axios.isAxiosError(error) && typeof error.response?.data?.error === 'string') {
            throw new Error(error.response.data.error)
        }
        throw error
    }
}

export function attachDesktopThread(identity: Identity, endpointId: string, threadId: string, mode: 'manual' | 'auto', signal: AbortSignal) {
    return desktopAction(identity, 'attach', { endpointId, threadId, mode }, signal)
}

export function detachDesktopThread(identity: Identity, sessionId: string) {
    return desktopAction(identity, 'detach', { sessionId })
}
