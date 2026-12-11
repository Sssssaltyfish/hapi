import { expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { I18nProvider } from '@/lib/i18n-context'
import { HtmlFilePreview } from './HtmlFilePreview'

const api = vi.hoisted(() => ({}))
vi.mock('@/lib/app-context', () => ({ useAppContext: () => ({ api }) }))
vi.mock('@/lib/file-html-preview', () => ({
    inlineHtmlAssets: async (html: string) => html,
    withoutSymlinkedAssets: () => vi.fn(),
}))

it('accepts selection messages only from the rendered sandbox and quotes the local page source', async () => {
    const onQuote = vi.fn()
    render(<I18nProvider><HtmlFilePreview sessionId="html-selection" filePath="artifacts/chart.html" html="<p>Revenue</p>" onQuote={onQuote} /></I18nProvider>)
    const frame = await screen.findByTitle('artifacts/chart.html') as HTMLIFrameElement
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(60, 200, 400, 500))
    const data = { type: 'hapi-html-preview-selection', text: 'Revenue', rect: { left: 40, top: 100, bottom: 118 } }
    fireEvent(window, new MessageEvent('message', { data, source: window }))
    expect(screen.queryByRole('button', { name: 'Quote selected text' })).toBeNull()
    fireEvent(window, new MessageEvent('message', { data, source: frame.contentWindow }))
    expect(screen.getByRole('toolbar')).toHaveStyle({ left: '100px', top: '266px' })
    fireEvent.click(screen.getByRole('button', { name: 'Quote selected text' }))
    expect(onQuote).toHaveBeenCalledExactlyOnceWith({ text: 'HTML preview: artifacts/chart.html\n\nRevenue' })
    expect(screen.queryByRole('toolbar')).toBeNull()
})
