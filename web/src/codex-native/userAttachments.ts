import type { MessageAttachment } from '@/chat/types'
import { getInlineMediaMimeType } from '@/lib/generatedInlineMedia'
import { isInlineMediaPath } from '@/lib/mediaPreview'
import { record } from './presentation'
import { projectNativeUserText } from './skillReferences'

// The daemon retains HAPI uploads as localImage or a standalone text input.
// Check the sent-file layout before interpreting anything the user typed as a file.
const sentFile = /[\\/]attachments[\\/]hapi[\\/][a-f0-9]{64}[\\/]sent[\\/]([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})[\\/]([^\\/\x00-\x1f]+)$/i
const fileText = /^File ("(?:[^"\\\r\n]|\\.)*"): ("(?:[^"\\\r\n]|\\.)*")$/u

function uploadedFile(input: unknown, index: number): MessageAttachment | undefined {
    const part = record(input)
    if (part.type === 'image' && typeof part.url === 'string') {
        if (isInlineMediaPath(part.url) && typeof part.mimeType === 'string' && /^(image|audio|video)\/[a-z0-9._+-]+$/i.test(part.mimeType)) {
            const [kind, extension] = part.mimeType.split('/')
            const filename = `${kind}-${index + 1}.${extension}`
            return { id: `inline-${index}`, filename, path: part.url, mimeType: part.mimeType, nativeUpload: true }
        }
        const match = /^data:(image\/(jpeg|png|webp|gif|avif));base64,/i.exec(part.url)
        if (!match) return
        const filename = `image-${index + 1}.${match[2].toLowerCase()}`
        return { id: `inline-${index}`, filename, path: '', mimeType: match[1].toLowerCase(),
            previewUrl: part.url, nativeUpload: true }
    }
    let path = part.path
    let label: unknown
    if (part.type === 'text' && typeof part.text === 'string') {
        const match = fileText.exec(part.text)
        if (!match) return
        try {
            label = JSON.parse(match[1])
            path = JSON.parse(match[2])
        } catch { return }
    } else if (part.type !== 'localImage') return
    if (typeof path !== 'string' || !/^(?:\/|[a-z]:[\\/]|\\\\)/i.test(path)) return
    const match = sentFile.exec(path)
    if (!match || label !== undefined && label !== match[2]) return
    return { id: match[1], filename: match[2], path, mimeType: getInlineMediaMimeType(path) ?? 'application/octet-stream', nativeUpload: true }
}

export function projectNativeUserInput(input: unknown) {
    const attachments: MessageAttachment[] = []
    if (!Array.isArray(input)) return { text: projectNativeUserText(input), attachments }
    const remaining = input.filter(part => {
        const attachment = uploadedFile(part, attachments.length)
        if (attachment) attachments.push(attachment)
        return !attachment
    })
    return { text: projectNativeUserText(remaining), attachments }
}
