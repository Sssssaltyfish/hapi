import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { killProcessByChildProcess } from '@/utils/process'
import { buildAgyAcpEnv } from './utils/agyAcpBackend'

export const AGY_PROBE_TIMEOUT_MS = 10_000

export type AgyCommandOutput = {
    stdout: string
    stderr: string
    exitCode: number | null
}

export async function runAgyCommand(
    command: string,
    args: string[],
    label: string,
    env: NodeJS.ProcessEnv,
    timeoutMs: number = AGY_PROBE_TIMEOUT_MS,
    cwd = homedir()
): Promise<AgyCommandOutput> {
    return new Promise((resolve, reject) => {
        const useProcessGroup = process.platform !== 'win32'
        const child = spawn(command, args, {
            cwd,
            env: buildAgyAcpEnv(env),
            stdio: ['ignore', 'pipe', 'pipe'],
            shell: false,
            windowsHide: process.platform === 'win32',
            ...(useProcessGroup ? { detached: true } : {})
        })

        let stdout = ''
        let stderr = ''
        let settled = false

        const finish = (cb: () => void) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            cb()
        }

        const timer = setTimeout(() => {
            if (useProcessGroup && child.pid) {
                try {
                    process.kill(-child.pid, 'SIGKILL')
                } catch {}
            } else {
                void killProcessByChildProcess(child, true).catch(() => undefined)
            }
            finish(() => reject(new Error(`Antigravity ${label} timed out`)))
        }, timeoutMs)

        child.stdout?.on('data', (chunk) => {
            stdout += chunk.toString()
        })
        child.stderr?.on('data', (chunk) => {
            stderr += chunk.toString()
        })
        child.on('error', (error) => {
            finish(() => reject(error))
        })
        child.on('close', (exitCode) => {
            finish(() => resolve({ stdout, stderr, exitCode }))
        })
    })
}

export function runAgyHeadlessCommand(
    command: string,
    promptCommand: string,
    env: NodeJS.ProcessEnv,
    timeoutMs?: number,
    cwd?: string
): Promise<AgyCommandOutput> {
    return runAgyCommand(command, ['-p', promptCommand, '--output-format', 'json'], promptCommand, env, timeoutMs, cwd)
}
