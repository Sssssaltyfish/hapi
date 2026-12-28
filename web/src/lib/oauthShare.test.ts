import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildSharePayloadFromDeepLink, ingestShareRequest } from './shareTransfer'
import { oauthShareError } from './oauthShare'

const origin = 'https://test.example:8444'
const control = 'https://test.example'
const callback = 'http://127.0.0.1:4321/auth/callback?code=private%2Bvalue&state=unique'

describe('OAuth Web Share Target', () => {
    const put = vi.fn(async () => 'ordinary')
    const post = vi.fn()
    function ingest(fields: Record<string, string>) {
        const form = new FormData()
        for (const [key, value] of Object.entries(fields)) form.set(key, value)
        const request = { url: origin + '/share', formData: async () => form } as Request
        return ingestShareRequest(request, { put })
    }

    beforeEach(() => {
        vi.stubEnv('VITE_HAPI_OAUTH_CONTROL_ORIGIN', control)
        vi.stubEnv('VITE_HAPI_OAUTH_SHARE_ORIGIN', origin)
        vi.stubGlobal('fetch', post)
    })
    afterEach(() => {
        vi.unstubAllGlobals()
        vi.unstubAllEnvs()
        vi.resetAllMocks()
    })

    it.each([callback, 'http://localhost:5555/return?error=denied&state=unique'])(
        'posts one isolated callback and uses a fixed review URL',
        async (url) => {
            post.mockResolvedValue({ ok: true, json: async () => ({ id: 'result', redirect: 'https://bad.invalid' }) })
            expect(await ingest({ text: 'Page title\n' + url, url })).toEqual({ redirectTo: control + '/auth/control/#oauth' })
            expect(post).toHaveBeenCalledTimes(1)
            expect(post).toHaveBeenCalledWith(control + '/auth/control/api/oauth/share', expect.objectContaining({
                method: 'POST', credentials: 'include', redirect: 'error', cache: 'no-store',
                referrerPolicy: 'no-referrer', body: JSON.stringify({ callback: url }),
            }))
            expect(put).not.toHaveBeenCalled()
        }
    )

    it.each([
        callback + '&state=other', callback + '#fragment', callback + '&error=other',
        callback.replace('4321', 'oops'), callback.replace('unique', ''), callback + '%',
        callback.replace('127.0.0.1', 'localhost.bad.example'), encodeURIComponent(callback),
        callback + ' ' + callback.replace('4321', '5555'),
    ])('keeps malformed or ambiguous callbacks out of storage and off the network', async (text) => {
        expect(await ingest({ text })).toEqual({ redirectTo: null })
        expect(post).not.toHaveBeenCalled()
        expect(put).not.toHaveBeenCalled()
    })

    it('fails closed on other deployments and absent configuration', async () => {
        vi.stubEnv('VITE_HAPI_OAUTH_SHARE_ORIGIN', control)
        expect(await ingest({ url: callback })).toEqual({ redirectTo: null })
        vi.stubEnv('VITE_HAPI_OAUTH_SHARE_ORIGIN', origin)
        vi.stubEnv('VITE_HAPI_OAUTH_CONTROL_ORIGIN', '')
        expect(await ingest({ text: callback })).toEqual({ redirectTo: null })
        expect(post).not.toHaveBeenCalled()
        expect(put).not.toHaveBeenCalled()
        expect(await oauthShareError('zh-CN').text()).toContain('登录')
    })

    it('does not fall back to sharing on network, login or match failures', async () => {
        post.mockRejectedValueOnce(new Error('offline'))
            .mockResolvedValueOnce({ ok: true, json: async () => ({}) })
            .mockResolvedValueOnce({ ok: false })
        for (let i = 0; i < 3; i++) expect(await ingest({ url: callback })).toEqual({ redirectTo: null })
        expect(put).not.toHaveBeenCalled()
    })

    it('rejects native fragments before any attachment download', async () => {
        await expect(buildSharePayloadFromDeepLink({ text: callback, fileUrl: origin })).rejects.toThrow()
        expect(post).not.toHaveBeenCalled()
    })

    it('preserves ordinary local links and non-loopback pages', async () => {
        for (const url of ['http://localhost:3000/docs', 'https://example.com/?code=example&state=CA']) {
            expect(await ingest({ url })).toEqual({ redirectTo: '/share?id=ordinary' })
        }
        expect(post).not.toHaveBeenCalled()
    })
})
