import { getInputStringAny } from '@/lib/toolInputUtils'

export const claudeTaskLabels = {
    TaskCreate: 'Create task',
    TaskGet: 'Read task',
    TaskList: 'List tasks',
    TaskUpdate: 'Update task',
    TaskStop: 'Stop task',
    TaskOutput: 'Read task output',
}

export function claudeTaskSummary(tool: string, input: unknown) {
    if (!Object.hasOwn(claudeTaskLabels, tool)) return
    const label = claudeTaskLabels[tool as keyof typeof claudeTaskLabels]
    const id = getInputStringAny(input, ['taskId', 'task_id'])
    return {
        title: id ? `${label} #${id}` : label,
        detail: [getInputStringAny(input, ['subject']), getInputStringAny(input, ['status'])].filter(Boolean).join(' · ') || null,
    }
}
