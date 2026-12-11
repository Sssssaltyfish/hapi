import type { AgentType } from './types'

/** Presentation choices keep execution transport separate from the wire flavor. */
export type CreationChoice = AgentType | 'codex-native'
export type CreationTarget =
    | { kind: 'runner'; machineId: string | null }
    | { kind: 'native'; endpointId: string | null }

export function creationChoiceFlavor(choice: CreationChoice): AgentType {
    return choice === 'codex-native' ? 'codex' : choice
}
