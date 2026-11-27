import { hasQueuedSkill, type QueuedSkillReference } from '@/utils/queuedSkillReference';

/** AGY expands a skill invocation at the beginning of a prompt. */
export async function resolveAgySkillPrompt(message: string, skill: QueuedSkillReference, directory: string): Promise<string> {
    if (!await hasQueuedSkill(skill, directory, 'agy')) return message;
    const attachments = message.slice(0, skill.offset).trim();
    const invocation = '/' + message.slice(skill.offset + 1);
    return attachments ? invocation + '\n\n' + attachments : invocation;
}
