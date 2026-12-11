import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/lib/i18n-context'
import { encodeBase64 } from '@/lib/utils'
import FilePage from './file'

const agyDirectory = '/home/example/.gemini/antigravity-cli/brain/00000000-0000-4000-8000-000000000005'
const mocks = vi.hoisted(() => ({
    path: '',
    artifact: false,
    api: {
        getGitDiffFile: vi.fn(),
        readSessionFile: vi.fn(),
        readAgyArtifact: vi.fn(),
        createSessionMediaUrl: vi.fn(),
    },
}))

vi.mock('@tanstack/react-router', () => ({
    useLocation: () => mocks.path,
    useNavigate: () => vi.fn(),
    useRouter: () => undefined,
    useParams: () => ({ sessionId: 'agy' }),
    useSearch: () => ({ path: encodeBase64(mocks.path), artifact: mocks.artifact }),
}))
vi.mock('@/hooks/queries/useSession', () => ({
    useSession: () => ({ session: { metadata: { path: '/work/repo', flavor: 'agy' } } }),
}))
vi.mock('@/lib/app-context', () => ({ useAppContext: () => ({ api: mocks.api }) }))
vi.mock('@/hooks/useAppGoBack', () => ({ useAppGoBack: () => vi.fn() }))
vi.mock('@/components/MarkdownRenderer', () => ({
    MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
}))

function renderFile(path: string, artifact = false) {
    mocks.path = path
    mocks.artifact = artifact
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    return render(<QueryClientProvider client={client}><I18nProvider><FilePage /></I18nProvider></QueryClientProvider>)
}

describe('session file media and diff eligibility', () => {
    beforeEach(() => {
        vi.resetAllMocks()
        mocks.api.getGitDiffFile.mockResolvedValue({ success: true, stdout: '' })
        mocks.api.readSessionFile.mockResolvedValue({ success: true, content: encodeBase64('Wave B plan preview') })
        mocks.api.createSessionMediaUrl.mockResolvedValue({ url: '/api/media/ticket', expiresAt: Date.now() + 60_000 })
    })

    it('opens an external Antigravity plan without requesting a Git diff', async () => {
        const plan = `${agyDirectory}/example_plan.md`
        renderFile(plan)
        await screen.findByText('Wave B plan preview')
        expect(mocks.api.readSessionFile).toHaveBeenCalledWith('agy', plan)
        expect(mocks.api.getGitDiffFile).not.toHaveBeenCalled()
    })

    it('opens a regular workspace link without requesting a Git diff', async () => {
        const file = '/work/repo/docs/example_plan.md'
        renderFile(file)
        await screen.findByText('Wave B plan preview')
        expect(mocks.api.getGitDiffFile).not.toHaveBeenCalled()
    })

    it.each([
        { file: '/exports/voice.wav', artifact: false, mimeType: 'audio/wav', element: 'audio' },
        { file: `${agyDirectory}/clip.mp4`, artifact: true, mimeType: 'video/mp4', element: 'video' },
        { file: '/exports/screen.png', artifact: false, mimeType: 'image/png', element: 'img' },
    ])('previews $file through its media ticket without loading base64', async ({ file, artifact, mimeType, element }) => {
        const { container } = renderFile(file, artifact)
        await waitFor(() => expect(container.querySelector(element)).toHaveAttribute('src', '/api/media/ticket'))
        expect(screen.getByRole('link', { name: 'Download file' })).toHaveAttribute('href', '/api/media/ticket?download=1')
        expect(mocks.api.createSessionMediaUrl).toHaveBeenCalledWith('agy', {
            path: file, mimeType, ...(artifact && { publishedArtifact: true }),
        }, expect.any(AbortSignal))
        expect(mocks.api.readAgyArtifact).not.toHaveBeenCalled()
        expect(mocks.api.readSessionFile).not.toHaveBeenCalled()
        expect(mocks.api.getGitDiffFile).not.toHaveBeenCalled()
    })
})
