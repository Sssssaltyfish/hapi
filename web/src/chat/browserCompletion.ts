// Desktop emits this as an entire assistant message part.
export function getBrowserCompletionTitle(text: string): string | undefined {
    const match = /^::browser-complete\{title="((?:[^"\\\r\n]|\\["\\])+)"\}[ \t]*(?:\r?\n)?$/.exec(text)
    return match?.[1].replace(/\\(["\\])/g, '$1').trim() || undefined
}
