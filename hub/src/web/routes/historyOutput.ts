/** Keep starts and final diagnostics, without cutting through a UTF-16 surrogate pair. */
export function historyPreview(text: string): string {
    if (text.length <= 4096) return text
    const head = text.slice(0, 768).replace(/[\uD800-\uDBFF]$/, '')
    const tail = text.slice(-256).replace(/^[\uDC00-\uDFFF]/, '')
    return head + '\n…\n' + tail
}
