import { z } from 'zod'

/** Scope for opening a file from a session. Enforced by the serving endpoint. */
export const fileAccessSchema = z.enum(['workspace', 'machine', 'host'])
export type FileAccess = z.infer<typeof fileAccessSchema>
