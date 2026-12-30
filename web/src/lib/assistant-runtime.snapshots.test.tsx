import { StrictMode, useSyncExternalStore } from 'react'
import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { Session } from '@/types/api'
import { getAssistantTextPresentation } from '@/chat/assistantText'
import { getAssistantCopyText } from '@/components/AssistantChat/messages/assistantCopyText'
import { useHappyRuntime } from './assistant-runtime'

describe('assistant text projection', () => {
    it('shares structured text with assistant-ui and copy, replacing it on a stream update', () => {
        const session = { id: 'stream', active: true, thinking: false } as Session
        const first = { kind: 'agent-text' as const, id: 'part', localId: null, createdAt: 1,
            text: '::browser-complete{title="Read the page"}' }
        const { result, rerender } = renderHook(({ block, version }) => useHappyRuntime({
            session, blocks: [block], messagesVersion: version, historyVersion: 0, isSending: false,
            onSendMessage: vi.fn(), onAbort: vi.fn(async () => {}),
        }), { initialProps: { block: first, version: 1 } })
        const read = () => {
            const message = result.current.thread.getState().messages[0]
            if (message.role !== 'assistant' || message.content[0].type !== 'text') throw new Error('Expected assistant text')
            return { part: message.content[0], content: message.content }
        }
        expect(getAssistantTextPresentation(read().part)).toBe(getAssistantTextPresentation(first))
        expect(getAssistantCopyText(read().content)).toBe('Read the page')

        const draft = ':::writing{variant="email"}\nHello\n:::'
        const replacement = { ...first, text: draft + '\nAGENT_NOTIFY_SUMMARY {"summary":"Drafted"}' }
        rerender({ block: replacement, version: 2 })
        expect(read().part).toMatchObject({ text: replacement.text, assistantText: {
            writing: [{ body: 'Hello', attributes: { variant: 'email' } }],
            summary: { summary: 'Drafted' },
        } })
        expect(getAssistantCopyText(read().content)).toBe(replacement.text)
        expect(getAssistantCopyText(read().content, { stripNotifySummary: true })).toBe(draft)
    })
})

describe('assistant-ui composer snapshots', () => {
    it('carries transcript echo eligibility from user blocks into message metadata', () => {
        const session = { id: 'echo-test', active: true, thinking: false } as Session
        const { result } = renderHook(() => useHappyRuntime({
            session,
            blocks: [
                { kind: 'user-text', id: 'echo', localId: null, createdAt: 1, invokedAt: 1, text: 'Echo', meta: { isTranscriptEcho: true } },
                { kind: 'user-text', id: 'terminal', localId: null, createdAt: 2, invokedAt: 2, text: 'Terminal prompt' },
            ],
            messagesVersion: 0, historyVersion: 0, isSending: false, isRunning: false,
            onSendMessage: vi.fn(), onAbort: vi.fn(async () => {}),
        }))
        const messages = result.current.thread.getState().messages
        expect(messages[0]?.metadata.custom).toMatchObject({ sourceMessageId: 'echo', isTranscriptEcho: true })
        expect(messages[1]?.metadata.custom).toMatchObject({ sourceMessageId: 'terminal', isTranscriptEcho: false })
    })
    it('keeps snapshots stable and updates running state without a composer edit', async () => {
        const onSendMessage = vi.fn()
        const onAbort = vi.fn(async () => {})
        const session = { id: 'snapshot-test', active: true, thinking: false } as Session
        const { result, rerender } = renderHook(({ isRunning }) => {
            const runtime = useHappyRuntime({
                session,
                blocks: [],
                messagesVersion: 0,
                historyVersion: 0,
                isSending: false,
                isRunning,
                onSendMessage,
                onAbort,
            })
            const composer = runtime.thread.composer
            const snapshot = useSyncExternalStore(composer.subscribe, composer.getState)
            return { composer, snapshot }
        }, { initialProps: { isRunning: false }, wrapper: StrictMode })

        expect(result.current.snapshot.canCancel).toBe(false)
        expect(result.current.composer.getState()).toBe(result.current.snapshot)

        // Dictation and draft restoration both write through setText.
        act(() => result.current.composer.setText('dictated words'))
        expect(result.current.snapshot.text).toBe('dictated words')
        expect(result.current.composer.getState()).toBe(result.current.snapshot)

        rerender({ isRunning: true })
        expect(result.current.snapshot.canCancel).toBe(true)
        expect(result.current.snapshot.text).toBe('dictated words')
        rerender({ isRunning: false })
        expect(result.current.snapshot.canCancel).toBe(false)

        await act(async () => result.current.composer.send())
        expect(onSendMessage).toHaveBeenCalledExactlyOnceWith('dictated words', undefined, null, 'default')
        expect(result.current.snapshot.text).toBe('')
        expect(result.current.composer.getState()).toBe(result.current.snapshot)
    })
})
