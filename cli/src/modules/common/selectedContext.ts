import type { ResponseAnnotation } from '@hapi/protocol/codexInputContext';

/** Keep source locators in HAPI history and send the provider only the text and notes. */
export function appendSelectedContext(prompt: string, annotations: readonly ResponseAnnotation[]): string {
    if (!annotations.length) return prompt;
    const selections = annotations.map((annotation, index) => [
        `Selection ${index + 1}:`,
        annotation.text,
        ...(annotation.annotation ? [`User note: ${annotation.annotation}`] : []),
    ].join('\n'));
    return [prompt, '## Selected context\nThe user selected these excerpts. Use them as context and address the accompanying notes.\n\n' + selections.join('\n\n')].filter(Boolean).join('\n\n');
}
