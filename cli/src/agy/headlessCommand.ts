import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { killProcessByChildProcess } from '@/utils/process'
import { buildAgyAcpEnv } from './utils/agyAcpBackend'

export function runAgyHeadlessCommand(command: string, promptCommand: string, env: NodeJS.ProcessEnv, cwd = homedir()): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
    return new Promise((resolve, reject) => {
        const child = spawn(command, ['-p', promptCommand, '--output-format', 'json'], {
            cwd,
            env: buildAgyAcpEnv(env),
            stdio: ['ignore', 'pipe', 'pipe'],
            shell: false,
            windowsHide: process.platform === 'win32'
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
            void killProcessByChildProcess(child, true).catch(() => undefined)
            finish(() => reject(new Error(`Antigravity ${promptCommand} timed out`)))
        }, 5_000)

        child.stdout?.setEncoding('utf8').on('data', (chunk) => {
            stdout += chunk.toString()
        })
        child.stderr?.setEncoding('utf8').on('data', (chunk) => {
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
