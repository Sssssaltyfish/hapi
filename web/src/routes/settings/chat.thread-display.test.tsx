import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionChat } from '@/components/SessionChat'
import { AppContextProvider } from '@/lib/app-context'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import type { ApiClient } from '@/api/client'
import type { DecryptedMessage, Session } from '@/types/api'
import SettingsChatPage from './chat'

vi.mock('@tanstack/react-router', async importOriginal => ({
    ...await importOriginal<typeof import('@tanstack/react-router')>(),
    useNavigate: () => async () => {},
}))
vi.mock('@/hooks/useAppGoBack', () => ({ useAppGoBack: () => () => {} }))

class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
beforeEach(() => {
    localStorage.clear()
    vi.stubGlobal('ResizeObserver', ResizeObserverStub)
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(800)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(800)
    Element.prototype.scrollTo = () => {}
})
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

const agent = (id: string, seq: number, data: unknown): DecryptedMessage => ({ id, seq, localId: id, createdAt: seq * 1000,
    content: { role: 'agent', content: { type: 'codex', data } } })

function shell(agyMessages?: DecryptedMessage[]) {
    const api = {
        getConversationCacheScope: () => ({ key: 'settings-thread-test' }),
        getHubSettings: async () => ({ sessionSummaryContract: false, sessionSummaryInChat: false }),
        fetchTranscriptionProviders: async () => [],
        getMachines: async () => ({ machines: [] }),
    } as unknown as ApiClient
    const session = { id: 'settings-thread', active: true, thinking: Boolean(agyMessages), activeTurnStartedAt: agyMessages ? 1000 : null,
        metadata: { flavor: agyMessages ? 'agy' : 'codex', path: '/repo', host: 'test' } } as Session
    const messages: DecryptedMessage[] = agyMessages ?? [
        { id: 'user', seq: 1, localId: 'user', createdAt: 1000, content: { role: 'user', content: { type: 'text', text: 'run the command' } } },
        agent('call', 2, { type: 'tool-call', callId: 'command', name: 'CodexBash', input: { command: 'printf display-regression' } }),
        agent('result', 3, { type: 'tool-call-result', callId: 'command', output: 'actual-command-output' }),
        agent('answer', 4, { type: 'message', message: 'Completed command' }),
    ]
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    return <QueryClientProvider client={client}><I18nProvider><ToastProvider>
        <AppContextProvider value={{ api, token: 'x.eyJucyI6InRlbmFudCJ9.x', baseUrl: 'http://localhost' }}>
            <section aria-label="Chat settings"><SettingsChatPage /></section>
            <section aria-label="Live thread"><SessionChat api={api} session={session} messages={messages}
                messagesWarning={null} hasMoreMessages={false} isSyncingTail={false} isCatchingUpFromCache={false}
                cachedTailFirstFrame={false} isLoadingMoreMessages={false} isSending={false} viewMode="tail"
                messagesVersion={0} historyVersion={0} tailRevision={0} onBack={() => {}} onRefresh={() => {}}
                onLoadMore={async () => 'terminal-stop' as never} onCancelLoadMore={() => {}}
                onSend={async () => false} onViewModeChange={() => {}} onJumpToTail={() => {}} />
            </section>
        </AppContextProvider>
    </ToastProvider></I18nProvider></QueryClientProvider>
}

describe('Chat settings through the actual session and thread tool cards', () => {
    it('marks only the live runner thought, then clears it on an identical settled snapshot', async () => {
        const thought = (id: string, seq: number, live = false) => agent(id, seq,
            { type: 'reasoning', id, message: id, ...(live && { live }) })
        const messages = [thought('old-start', 1), thought('old-end', 2, true),
            agent('text', 3, { type: 'message', message: 'next step' }),
            thought('new-start', 4), thought('new-end', 5, true)]
        const view = render(shell(messages))
        const headers = () => view.container.querySelectorAll('[data-hapi-scroll-anchors] button[aria-expanded]')
        await waitFor(() => expect(headers()).toHaveLength(2))
        expect(headers()[0]).not.toHaveAccessibleName(/Running|old-end/i)
        expect(headers()[1]).toHaveAccessibleName(/Running.*new-end/i)
        view.rerender(shell([...messages.slice(0, -1), thought('new-end', 5)]))
        await waitFor(() => expect(headers()[1]).not.toHaveAccessibleName(/Running|new-end/i))
    })

    it('updates visible tool cards from chat settings and restores the selected detail and grouping', async () => {
        localStorage.setItem('hapi-tool-card-display-mode', 'detailed')
        const view = render(shell())
        const settings = within(screen.getByRole('region', { name: 'Chat settings' }))
        const thread = within(screen.getByRole('region', { name: 'Live thread' }))
        expect(settings.getByRole('radio', { name: 'By activity' })).toBeChecked()
        expect(await thread.findByText('actual-command-output')).toBeInTheDocument()
        fireEvent.click(settings.getByRole('radio', { name: /Minimal/ }))
        fireEvent.click(settings.getByRole('radio', { name: 'Separate calls' }))
        const command = await thread.findByText('printf display-regression')
        expect(thread.queryByText('actual-command-output')).not.toBeInTheDocument()
        fireEvent.click(command.closest('button')!)
        expect(await screen.findByRole('dialog')).toHaveTextContent('actual-command-output')
        fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
        fireEvent.click(settings.getByRole('radio', { name: 'Combined' }))
        view.unmount()
        render(shell())
        const restoredSettings = within(screen.getByRole('region', { name: 'Chat settings' }))
        expect(restoredSettings.getByRole('radio', { name: /Minimal/ })).toBeChecked()
        expect(restoredSettings.getByRole('radio', { name: 'Combined' })).toBeChecked()
    })
})
