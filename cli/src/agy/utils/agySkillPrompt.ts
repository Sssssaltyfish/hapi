import { hasQueuedSkill, type QueuedSkillReference } from '@/utils/queuedSkillReference';
import { resolveSkill } from '@/modules/common/skills';

/** AGY expands a skill invocation at the beginning of a prompt. */
export async function resolveAgySkillPrompt(message: string, skill: QueuedSkillReference, directory: string): Promise<string> {
    if (!await hasQueuedSkill(skill, directory, 'agy')) return message;
    const attachments = message.slice(0, skill.offset).trim();
    const invocation = '/' + message.slice(skill.offset + 1);
    return attachments ? invocation + '\n\n' + attachments : invocation;
}

export async function resolveAgyVisualizeCommand(message: string, directory: string, commands: readonly { name: string }[]): Promise<string> {
    const invocation = /^\s*\/generative_ui(?=\s|$)\s*/.exec(message);
    if (!invocation || commands.some(command => command.name === 'generative_ui')) return message;

    const request = message.slice(invocation[0].length).trim() || 'Visualize what we are discussing.';
    if (commands.some(command => command.name === 'hapi-visualize')) return `/hapi-visualize ${request}`;

    const skill = await resolveSkill('hapi-visualize', directory, { flavor: 'agy' });
    if (!skill) throw new Error('The hapi-visualize skill is unavailable.');
    return `${skill.body}\n\n${request}`;
}
