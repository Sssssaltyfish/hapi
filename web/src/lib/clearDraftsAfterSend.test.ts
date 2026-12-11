import { describe, it, expect } from 'vitest'
import { getDraft, markDraftEdited, saveDraft } from '@/lib/composer-drafts'
import { getDraftAttachments, getRestoredUploadMetadata, saveDraftAttachments } from '@/lib/composer-attachment-drafts'
import { appendResponseAnnotation } from '@/lib/responseAnnotations'
import { captureDraftForSend, clearDraftsAfterSend } from './clearDraftsAfterSend'

describe('clearDraftsAfterSend', () => {
    it('clears the submitted text even if the live composer has already reset', () => {
        const sessionId = 'submitted-session'
        saveDraft(sessionId, 'Review this')
        const submitted = captureDraftForSend(sessionId, [])
        markDraftEdited(sessionId)
        saveDraft(sessionId, 'Review this')

        clearDraftsAfterSend([submitted])
        expect(getDraft(sessionId)).toBe('')
    })

    it('checks each draft from a resumed send independently', () => {
        saveDraft('original-session', 'Review this')
        saveDraft('resumed-session', 'Review this')
        const submitted = [captureDraftForSend('original-session', []), captureDraftForSend('resumed-session', [])]
        saveDraft('resumed-session', 'A new review')

        clearDraftsAfterSend(submitted)
        expect(getDraft('original-session')).toBe('')
        expect(getDraft('resumed-session')).toBe('A new review')
    })

    it('preserves a file quote and attachments added while the preceding message was sending', async () => {
        const sessionId = 'follow-up-session'
        const sent = { id: 'sent-file', file: new File(['old'], 'review.txt') }
        const followUp = { id: 'new-file', file: new File(['new'], 'follow-up.txt'), path: '/tmp/follow-up.txt' }
        saveDraft(sessionId, 'Review this')
        saveDraftAttachments(sessionId, [sent])
        const submitted = captureDraftForSend(sessionId, [sent.id])

        const next = appendResponseAnnotation('Next review', { text: 'File: docs/README.md\n\nHeading', annotation: 'Check this line' })
        saveDraft(sessionId, next)
        saveDraftAttachments(sessionId, [sent, followUp])

        clearDraftsAfterSend([submitted])
        expect(getDraft(sessionId)).toBe(next)
        const kept = await getDraftAttachments(sessionId)
        expect(kept.map(file => file.name)).toEqual([followUp.file.name])
        expect(getRestoredUploadMetadata(kept[0]!)).toMatchObject({ id: followUp.id, path: followUp.path })
    })
})
