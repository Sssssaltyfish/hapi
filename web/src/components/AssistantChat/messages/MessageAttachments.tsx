import type { MessageAttachment } from '@/chat/types'
import { useOptionalHappyChatContext } from '../context'
import { FilePathAnchor } from '@/components/assistant-ui/markdown-text'
import { MarkdownMediaPreview } from '@/components/assistant-ui/markdown-inline-media'
import { FileIcon } from '@/components/FileIcon'
import { isImageMimeType } from '@/lib/fileAttachments'
import { isInlineMediaPath } from '@/lib/mediaPreview'
import { isInlineAudioMimeType, isInlineVideoMimeType } from '@/lib/generatedInlineMedia'
import { ImagePreview } from '@/components/ImagePreview'

function formatFileSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function ImageAttachment(props: { attachment: MessageAttachment }) {
    const { attachment } = props
    return (
        <ImagePreview
            src={attachment.previewUrl ?? ''}
            fileName={attachment.filename}
            label={attachment.filename}
            fileSize={attachment.size}
            buttonClassName="relative overflow-hidden rounded-lg text-left cursor-zoom-in"
            imageClassName="max-h-48 max-w-full object-contain"
            caption={(
                <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/60 to-transparent px-2 py-1.5">
                    <span className="text-xs text-white/90 line-clamp-1">
                        {attachment.filename}
                    </span>
                </div>
            )}
        />
    )
}

function FileAttachment(props: { attachment: MessageAttachment }) {
    const { attachment } = props
    const chat = useOptionalHappyChatContext()
    const source = attachment.previewUrl ?? attachment.path
    if (chat && isInlineMediaPath(source) && (isInlineAudioMimeType(attachment.mimeType) || isInlineVideoMimeType(attachment.mimeType))) {
        return <MarkdownMediaPreview source={{ local: true, src: source, mimeType: attachment.mimeType }}
            label={attachment.filename} />
    }
    const card = (
        <div className="flex items-center gap-2 rounded-lg bg-[var(--app-bg)] px-3 py-2">
            <FileIcon fileName={attachment.filename} size={24} />
            <div className="min-w-0 flex-1">
                <div className="truncate text-base font-medium text-[var(--app-fg)]">
                    {attachment.filename}
                </div>
                {attachment.size !== undefined && <div className="text-xs text-[var(--app-hint)]">
                    {formatFileSize(attachment.size)}
                </div>}
            </div>
        </div>
    )
    return chat?.metadata?.nativeCodex && 'nativeUpload' in attachment
        ? <FilePathAnchor href={attachment.path} filePath={attachment.path} sessionId={chat.sessionId}>{card}</FilePathAnchor>
        : card
}

export function MessageAttachments(props: { attachments: MessageAttachment[] }) {
    const { attachments } = props
    const native = useOptionalHappyChatContext()?.metadata?.nativeCodex
    if (!attachments || attachments.length === 0) return null

    const isImage = (a: MessageAttachment) => isImageMimeType(a.mimeType) && (a.previewUrl || isInlineMediaPath(a.path) || (native && 'nativeUpload' in a))
    const images = attachments.filter(isImage)
    const files = attachments.filter(a => !isImage(a))

    return (
        <div className="mt-2 flex flex-col gap-2">
            {images.length > 0 && (
                <div
                    className="hapi-share-media-grid flex flex-wrap gap-2"
                    data-hapi-image-count={images.length}
                >
                    {images.map(attachment => attachment.previewUrl && !isInlineMediaPath(attachment.previewUrl)
                        ? <ImageAttachment key={attachment.id} attachment={attachment} />
                        : <MarkdownMediaPreview key={attachment.id} source={{ local: true,
                            src: attachment.previewUrl ?? attachment.path, mimeType: attachment.mimeType }}
                            label={attachment.filename} imageProps={{ className: 'max-h-48 object-contain' }} />)}
                </div>
            )}
            {files.length > 0 && (
                <div className="flex flex-col gap-1.5">
                    {files.map(attachment => (
                        <FileAttachment key={attachment.id} attachment={attachment} />
                    ))}
                </div>
            )}
        </div>
    )
}
