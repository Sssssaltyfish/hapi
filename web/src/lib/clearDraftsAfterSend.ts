import { clearDraft, getSavedDraftRevision } from '@/lib/composer-drafts'
import { removeSentDraftAttachments } from '@/lib/composer-attachment-drafts'

export function captureDraftForSend(sessionId: string, attachmentIds: readonly string[], ownsText = true) {
    return {
        sessionId,
        savedRevision: ownsText ? getSavedDraftRevision(sessionId) : undefined,
        attachmentIds,
    }
}

export type SentComposerDraft = ReturnType<typeof captureDraftForSend>

export function clearDraftsAfterSend(drafts: readonly SentComposerDraft[]): void {
    for (const { sessionId, savedRevision, attachmentIds } of drafts) {
        if (savedRevision !== undefined && getSavedDraftRevision(sessionId) === savedRevision) {
            clearDraft(sessionId)
        }
        void removeSentDraftAttachments(sessionId, attachmentIds)
    }
}
