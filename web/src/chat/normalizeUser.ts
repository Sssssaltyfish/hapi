import type { MessageAttachment, NormalizedMessage } from '@/chat/types'
import { isObject } from '@hapi/protocol'

function parseAttachments(raw: unknown): MessageAttachment[] | undefined {
    if (!Array.isArray(raw)) return undefined
    const attachments: MessageAttachment[] = []
    for (const item of raw) {
        if (
            isObject(item) &&
            typeof item.id === 'string' &&
            typeof item.filename === 'string' &&
            typeof item.mimeType === 'string' &&
            typeof item.path === 'string'
        ) {
            const file = {
                id: item.id,
                filename: item.filename,
                mimeType: item.mimeType,
                path: item.path,
                previewUrl: typeof item.previewUrl === 'string' ? item.previewUrl : undefined
            }
            if (typeof item.size === 'number') attachments.push({ ...file, size: item.size })
            else if (item.nativeUpload === true) attachments.push({ ...file, nativeUpload: true })
        }
    }
    return attachments.length > 0 ? attachments : undefined
}

export function normalizeUserRecord(
    messageId: string,
    localId: string | null,
    createdAt: number,
    content: unknown,
    meta?: unknown,
): NormalizedMessage | null {
    if (typeof content === 'string') {
        return {
            id: messageId,
            localId,
            createdAt,
            role: 'user',
            content: { type: 'text', text: content },
            isSidechain: false,
            meta
        }
    }

    if (isObject(content) && content.type === 'text' && typeof content.text === 'string') {
        const attachments = parseAttachments(content.attachments)
        return {
            id: messageId,
            localId,
            createdAt,
            role: 'user',
            content: { type: 'text', text: content.text, attachments },
            isSidechain: false,
            meta
        }
    }

    return null
}
