import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { AgyReportCommand } from '@hapi/protocol/slashCommands'
import { getAgentLaunchCommand } from '@/agent/agentLaunchCommand'
import { runAgyHeadlessCommand } from './headlessCommand'
import { buildAgyAcpEnv } from './utils/agyAcpBackend'

export async function readAgyCommandReport(cwd: string, command: AgyReportCommand): Promise<string> {
    const executable = getAgentLaunchCommand('agy', process.env)
    // Older print-mode clients can send slash commands to the model as prompts.
    const help = await promisify(execFile)(executable, ['--help'], {
        cwd, env: buildAgyAcpEnv(process.env), timeout: 5000, windowsHide: true,
    })
    if (!(help.stdout + help.stderr).includes('--disable-slash-commands')) {
        throw new Error('This Antigravity CLI does not advertise print-mode slash commands')
    }
    const run = async (name: string) => {
        const { stdout, exitCode } = await runAgyHeadlessCommand(executable, '/' + name, process.env, undefined, cwd)
        if (exitCode !== 0) throw new Error('Antigravity could not read /' + name + ' (exit ' + exitCode + ')')
        const result = JSON.parse(stdout)
        if (result?.num_turns !== 0 || result.command?.name !== name || typeof result.response !== 'string') {
            throw new Error('Antigravity did not return the requested command report')
        }
        return result
    }
    const catalog = (await run('help')).command.data?.commands
    if (!Array.isArray(catalog) || !catalog.some(entry => entry?.name === command)) {
        throw new Error('This Antigravity CLI does not provide /' + command)
    }
    return (await run(command)).response
}
