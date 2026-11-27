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

function shell() {
    const api = {
        getConversationCacheScope: () => ({ key: 'settings-thread-test' }),
        getHubSettings: async () => ({ sessionSummaryContract: false, sessionSummaryInChat: false }),
        fetchTranscriptionProviders: async () => [],
        getMachines: async () => ({ machines: [] }),
    } as unknown as ApiClient
    const session = { id: 'settings-thread', active: true, thinking: false, activeTurnStartedAt: null,
        metadata: { flavor: 'codex', path: '/repo', host: 'test' } } as Session
    const agent = (id: string, seq: number, data: unknown): DecryptedMessage => ({ id, seq, localId: id, createdAt: seq * 1000,
        content: { role: 'agent', content: { type: 'codex', data } } })
    const messages: DecryptedMessage[] = [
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
    it('changes a mounted thread to a one-line minimal card, expands details, and retains independent grouping across remount', async () => {
        localStorage.setItem('hapi-tool-card-display-mode', 'detailed')
        const view = render(shell())
        const settings = within(screen.getByRole('region', { name: 'Chat settings' }))
        const thread = within(screen.getByRole('region', { name: 'Live thread' }))
        expect(settings.getByRole('radio', { name: 'By activity' })).toBeChecked()
        expect(await thread.findByText('actual-command-output')).toBeInTheDocument()
        fireEvent.click(settings.getByRole('radio', { name: /Minimal/ }))
        fireEvent.click(settings.getByRole('radio', { name: 'Separate calls' }))
        const command = await thread.findByText('printf display-regression')
        expect(command).toHaveClass('truncate', 'whitespace-nowrap')
        expect(thread.queryByText('actual-command-output')).not.toBeInTheDocument()
        fireEvent.click(command.closest('button')!)
        expect(await screen.findByRole('dialog')).toHaveTextContent('actual-command-output')
        fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
        fireEvent.click(settings.getByRole('radio', { name: 'Combined' }))
        expect(settings.getByRole('radio', { name: /Minimal/ })).toBeChecked()
        fireEvent.click(settings.getByRole('checkbox', { name: 'Collapse grouped tool calls by default' }))
        expect(settings.getByRole('radio', { name: /Minimal/ })).toBeChecked()
        expect(settings.getByRole('radio', { name: 'Combined' })).toBeChecked()
        const saved = localStorage.getItem('hapi-tool-display-preferences')
        expect(JSON.parse(saved!)).toEqual({ terminalToolDisplayMode: 'minimal', toolGroupingMode: 'grouped' })
        view.unmount()
        render(shell())
        const restoredSettings = within(screen.getByRole('region', { name: 'Chat settings' }))
        expect(restoredSettings.getByRole('radio', { name: /Minimal/ })).toBeChecked()
        expect(restoredSettings.getByRole('radio', { name: 'Combined' })).toBeChecked()
        fireEvent.click(restoredSettings.getByRole('radio', { name: 'Separate calls' }))
        expect(await within(screen.getByRole('region', { name: 'Live thread' })).findByText('printf display-regression')).toHaveClass('truncate', 'whitespace-nowrap')
        fireEvent.click(restoredSettings.getByRole('radio', { name: /Detailed/ }))
        expect(await within(screen.getByRole('region', { name: 'Live thread' })).findByText('actual-command-output')).toBeInTheDocument()
    })
})
