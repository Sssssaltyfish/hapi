import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { PropsWithChildren } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/lib/i18n-context'
import { formatFileMetadata } from '@/lib/file-metadata'
import { encodeBase64 } from '@/lib/utils'
import { clearDraft, getDraft, saveDraft } from '@/lib/composer-drafts'
import { splitResponseAnnotations } from '@/lib/responseAnnotations'
import FilePage from './file'

const goBackMock = vi.fn()
const navigateMock = vi.hoisted(() => vi.fn())
const copyMock = vi.hoisted(() => vi.fn())
const getGitDiffFileMock = vi.hoisted(() => vi.fn())
const readSessionFileMock = vi.hoisted(() => vi.fn())

const sampleMarkdown = '# Heading\n\n| Col A | Col B |\n| --- | --- |\n| one | two |'
const filePath = 'docs/README.md'
const encodedPath = encodeBase64(filePath)
const encodedContent = encodeBase64(sampleMarkdown)
const fileSize = 1024
const fileModified = 1_784_175_060_000
let nextEntry = 0
let route: { entryKey: string; path: string; line?: number; staged?: boolean }

vi.mock('@tanstack/react-router', () => ({
    useLocation: () => route.entryKey,
    useNavigate: () => navigateMock,
    useRouter: () => undefined,
    useParams: () => ({ sessionId: 'session-1' }),
    useSearch: () => ({
        path: route.path,
        line: route.line,
        staged: route.staged,
    }),
}))

vi.mock('@/lib/app-context', () => ({
    useAppContext: () => ({
        api: {
            getSession: vi.fn(async () => ({ session: { id: 'session-1', metadata: { path: '/repo', host: 'local', flavor: 'claude' } } })),
            getGitDiffFile: getGitDiffFileMock,
            readSessionFile: readSessionFileMock,
        },
    }),
}))

vi.mock('@/hooks/useAppGoBack', () => ({
    useAppGoBack: () => goBackMock,
}))

vi.mock('@/hooks/useCopyToClipboard', () => ({
    useCopyToClipboard: () => ({
        copied: false,
        copy: copyMock,
    }),
}))

vi.mock('@/lib/shiki', () => ({
    langAlias: { md: 'markdown' },
    useShikiHighlighter: (content: string) => content,
}))

vi.mock('@/components/MarkdownRenderer', () => ({
    MarkdownRenderer: (props: { content: string }) => (
        <div data-testid="markdown-preview">{props.content}</div>
    ),
}))

function renderWithProviders() {
    const queryClient = new QueryClient({
        defaultOptions: {
            queries: { retry: false },
        },
    })
    const wrapper = ({ children }: PropsWithChildren) => (
        <QueryClientProvider client={queryClient}>
            <I18nProvider>{children}</I18nProvider>
        </QueryClientProvider>
    )
    return render(<FilePage />, { wrapper })
}

describe('FilePage markdown preview', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        route = { entryKey: `entry-${++nextEntry}`, path: encodedPath }
        getGitDiffFileMock.mockResolvedValue({ success: true, stdout: '' })
        readSessionFileMock.mockResolvedValue({
            success: true,
            content: encodedContent,
            size: fileSize,
            modified: fileModified,
        })
        window.localStorage.clear()
        window.sessionStorage.clear()
    })

    it('renders markdown preview by default and toggles to source', async () => {
        renderWithProviders()

        await waitFor(() => {
            expect(screen.getByTestId('markdown-preview')).toHaveTextContent('# Heading')
        })
        expect(screen.getByTestId('markdown-preview').closest('.file-preview-scroll-content')).not.toBeNull()
        expect(screen.getByTestId('markdown-preview').closest('.file-preview-scroll-y')).not.toBeNull()
        expect(screen.getByText(formatFileMetadata(fileSize, fileModified, 'en')!)).toBeInTheDocument()
        expect(screen.getAllByText(filePath)).toHaveLength(1)
        const previewCopyButton = screen.getByRole('button', { name: 'Copy file content' })
        expect(previewCopyButton.closest('[data-hapi-file-content-header="true"]')).not.toBeNull()
        expect(previewCopyButton).not.toHaveClass('absolute')
        fireEvent.click(previewCopyButton)
        expect(copyMock).toHaveBeenCalledWith(sampleMarkdown)
        expect(screen.getByRole('button', { name: 'Preview' })).toHaveClass('opacity-80')

        fireEvent.click(screen.getByRole('button', { name: 'Source' }))

        await waitFor(() => {
            expect(screen.getByRole('code')).toHaveTextContent('# Heading')
        })
        const sourcePreview = screen.getByRole('code').closest('[data-hapi-file-source-preview="true"]')
        const sourceCopyButton = screen.getByRole('button', { name: 'Copy file content' })
        expect(sourcePreview).not.toBeNull()
        expect(sourcePreview).toContainElement(sourceCopyButton)
        expect(sourceCopyButton.closest('[data-hapi-file-content-header="true"]')).not.toBeNull()
        expect(sourceCopyButton).not.toHaveClass('absolute')
        expect(screen.queryByTestId('markdown-preview')).not.toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
        await waitFor(() => {
            expect(screen.getByTestId('markdown-preview')).toBeInTheDocument()
        })
    })

    it('collapses long preview errors until clicked', async () => {
        route.staged = false
        const tail = 'FULL ERROR TAIL'
        const longError = `Command failed: git diff --no-ext-diff -- TASKS.md ${'diagnostic '.repeat(30)}${tail}`
        getGitDiffFileMock.mockResolvedValue({ success: false, error: longError })

        renderWithProviders()

        const errorToggle = await screen.findByRole('button', { name: /Show full error/ })
        expect(screen.getAllByRole('alert')).toHaveLength(1)
        expect(errorToggle).toHaveAttribute('aria-expanded', 'false')
        expect(errorToggle).toHaveTextContent('…')
        expect(errorToggle).not.toHaveTextContent(tail)

        fireEvent.click(errorToggle)
        expect(errorToggle).toHaveAttribute('aria-expanded', 'true')
        expect(errorToggle).toHaveTextContent(longError)

        fireEvent.click(errorToggle)
        expect(errorToggle).toHaveAttribute('aria-expanded', 'false')
        expect(errorToggle).not.toHaveTextContent(tail)
    })

    it('keeps an editable file quote on the file page and restores it with the conversation draft', async () => {
        saveDraft('session-1', 'Review this')
        const view = renderWithProviders()
        await screen.findByTestId('markdown-preview')
        fireEvent.click(screen.getByRole('button', { name: 'Source' }))
        const code = await screen.findByRole('code')
        const range = document.createRange()
        range.setStart(code.firstChild!, 2)
        range.setEnd(code.firstChild!, 9)
        Object.defineProperty(range, 'getClientRects', { value: () => [new DOMRect(180, 220, 80, 24)] })
        const selection = window.getSelection()!
        selection.removeAllRanges()
        selection.addRange(range)
        fireEvent(document, new Event('selectionchange'))
        expect(screen.getByRole('toolbar')).toHaveStyle({ left: '180px', top: '186px' })
        fireEvent.click(screen.getByRole('button', { name: 'Quote selected text' }))
        expect(navigateMock).not.toHaveBeenCalled()
        expect(screen.getByRole('code')).toBe(code)
        expect(screen.getByTestId('response-annotation-cards')).toHaveTextContent('File: docs/README.md · L1–1 Heading')
        fireEvent.change(screen.getByRole('textbox', { name: 'Notes for quote 1' }), { target: { value: 'Explain the heading' } })
        expect(splitResponseAnnotations(getDraft('session-1'))).toEqual({
            body: 'Review this',
            annotations: [{ text: 'File: docs/README.md · L1–1\n\nHeading', annotation: 'Explain the heading' }],
        })

        fireEvent.click(screen.getByRole('button', { name: 'Return to conversation' }))
        expect(navigateMock).toHaveBeenCalledWith(expect.objectContaining({ to: '/sessions/$sessionId', params: { sessionId: 'session-1' } }))
        view.unmount()
        const restoredView = renderWithProviders()
        expect(screen.getByRole('textbox', { name: 'Notes for quote 1' })).toHaveValue('Explain the heading')
        fireEvent.click(screen.getByRole('button', { name: 'Remove quote' }))
        expect(screen.queryByTestId('response-annotation-cards')).not.toBeInTheDocument()
        expect(getDraft('session-1')).toBe('Review this')
        restoredView.unmount()
        clearDraft('session-1')
    })

    it('uses the shared code-wrap preference for the source preview', async () => {
        window.localStorage.setItem('hapi-code-wrap', '1')
        renderWithProviders()

        await waitFor(() => {
            expect(screen.getByTestId('markdown-preview')).toBeInTheDocument()
        })
        fireEvent.click(screen.getByRole('button', { name: 'Source' }))

        await waitFor(() => {
            expect(screen.getByRole('code')).toHaveTextContent('# Heading')
        })
        const sourceCode = screen.getByRole('code')
        const sourcePre = sourceCode.closest('pre')
        const wrapToggle = screen.getByRole('button', { pressed: true })

        expect(wrapToggle).toBeInTheDocument()
        expect(sourcePre).toHaveStyle({ whiteSpace: 'pre-wrap', wordBreak: 'break-word' })

        fireEvent.click(wrapToggle)

        expect(screen.getByRole('button', { pressed: false })).toBeInTheDocument()
        expect(sourcePre).toHaveStyle({ whiteSpace: 'pre' })
        expect(window.localStorage.getItem('hapi-code-wrap')).toBeNull()
    })

    it('preserves the file preview scroll position across route remounts', async () => {
        const firstRender = renderWithProviders()

        await waitFor(() => {
            expect(screen.getByTestId('markdown-preview')).toBeInTheDocument()
        })
        const firstScrollRegion = document.querySelector('[data-hapi-file-scroll="true"]') as HTMLElement
        expect(firstScrollRegion).not.toBeNull()
        firstScrollRegion.scrollTop = 123
        firstRender.unmount()

        renderWithProviders()
        await waitFor(() => {
            expect(screen.getByTestId('markdown-preview')).toBeInTheDocument()
        })
        const secondScrollRegion = document.querySelector('[data-hapi-file-scroll="true"]') as HTMLElement
        expect(secondScrollRegion.scrollTop).toBe(123)
    })

    it('returns to each history entry’s view and position when navigating between files', async () => {
        route.staged = true
        const markdownEntry = route
        const textEntry = { entryKey: 'linked-text', path: encodeBase64('guide.txt'), line: 10 }
        getGitDiffFileMock.mockResolvedValue({ success: true, stdout: '@@ -1 +1 @@\n-before\n+after' })
        readSessionFileMock.mockImplementation(async (_: string, path: string) => ({
            success: true,
            content: path === filePath ? encodedContent : encodeBase64('Linked text'),
        }))
        const view = renderWithProviders()
        await screen.findByText('after')
        fireEvent.click(screen.getByRole('button', { name: 'File' }))
        await screen.findByTestId('markdown-preview')
        const currentScrollRegion = () => view.container.querySelector<HTMLElement>('[data-hapi-file-scroll]')!
        currentScrollRegion().scrollTop = 123

        const goToEntry = (entry: typeof route) => {
            route = entry
            view.rerender(<FilePage />)
        }
        goToEntry(textEntry)
        expect(await screen.findByRole('code')).toHaveTextContent('Linked text')
        currentScrollRegion().scrollTop = 456

        goToEntry(markdownEntry)
        await screen.findByTestId('markdown-preview')
        expect(currentScrollRegion().scrollTop).toBe(123)

        goToEntry(textEntry)
        expect(await screen.findByRole('code')).toHaveTextContent('Linked text')
        expect(currentScrollRegion().scrollTop).toBe(456)

        // Opening the same Markdown file again should use its initial diff view.
        goToEntry({ ...markdownEntry, entryKey: 'fresh-markdown' })
        await screen.findByText('after')
        expect(currentScrollRegion().scrollTop).toBe(0)
    })
})
