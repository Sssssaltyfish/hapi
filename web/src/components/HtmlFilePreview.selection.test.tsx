import { beforeEach, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { I18nProvider } from '@/lib/i18n-context'
import { HtmlFilePreview } from './HtmlFilePreview'
import { getDraft, saveDraft } from '@/lib/composer-drafts'
import { splitResponseAnnotations } from '@/lib/responseAnnotations'

const api = vi.hoisted(() => ({}))
vi.mock('@/lib/app-context', () => ({ useAppContext: () => ({ api }) }))
vi.mock('@/lib/file-html-preview', () => ({
    inlineHtmlAssets: async (html: string) => html,
    withoutSymlinkedAssets: () => vi.fn(),
}))

beforeEach(() => { saveDraft('html-selection', '') })

it('accepts selection messages only from the rendered sandbox and quotes the local page source', async () => {
    const onQuoted = vi.fn()
    render(<I18nProvider><HtmlFilePreview sessionId="html-selection" filePath="artifacts/chart.html" html="<p>Revenue</p>" metadata={{ flavor: 'agy', capabilities: { responseAnnotations: true } }} onQuoted={onQuoted} /></I18nProvider>)
    const frame = await screen.findByTitle('artifacts/chart.html') as HTMLIFrameElement
    const data = { type: 'hapi-html-preview-selection', text: 'Revenue' }
    fireEvent(window, new MessageEvent('message', { data, source: window }))
    expect(screen.queryByRole('button', { name: 'Quote selected text' })).toBeNull()
    fireEvent(window, new MessageEvent('message', { data, source: frame.contentWindow }))
    fireEvent.click(screen.getByRole('button', { name: 'Quote selected text' }))
    expect(splitResponseAnnotations(getDraft('html-selection')).annotations)
        .toEqual([{ text: 'HTML preview: artifacts/chart.html\n\nRevenue' }])
    expect(onQuoted).toHaveBeenCalledOnce()
})
