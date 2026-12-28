// Classify more broadly than we accept. A broken or truncated callback must
// never fall through into a session draft, even in builds without a control UI.
function looksSensitive(value: string): boolean {
    const normalized = value.replace(/%([\da-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
        .replace(/[\t\r\n]/g, '')
    return /https?:[\\/]+(?:localhost|127\.0\.0\.1)\b/i.test(normalized)
        && /(?:[?&#;\s](?:code|error|state)\b|\/callback\b)/i.test(normalized)
}

export function hasOAuthShare(fields: Iterable<unknown>): boolean {
    for (const value of fields) {
        if (typeof value === 'string' && looksSensitive(value)) return true
    }
    return false
}

function validCallback(value: string): boolean {
    if (!/^http:\/\/(?:localhost|127\.0\.0\.1):[0-9]+\//i.test(value)
        || /[\s\\#]|%(?![a-f\d]{2})/i.test(value)) return false
    const url = new URL(value)
    const params = url.searchParams
    const results = [...params.getAll('code'), ...params.getAll('error')]
    return url.port !== '0' && params.getAll('state').length === 1 && !!params.get('state')?.trim()
        && results.length === 1 && !!results[0].trim()
}

// Only an explicit HTTPS deployment pair can receive a callback. The control
// service matches state and redirect URI and still requires user confirmation.
export async function forwardOAuthShare(form: FormData, origin: string): Promise<string | null> {
    const control = import.meta.env.VITE_HAPI_OAUTH_CONTROL_ORIGIN
    const share = import.meta.env.VITE_HAPI_OAUTH_SHARE_ORIGIN
    try {
        if (!share || origin !== share || !origin.startsWith('https://')
            || !control || !control.startsWith('https://') || new URL(control).origin !== control) return null
        const candidates = new Set<string>()
        for (const key of ['url', 'text']) {
            for (const value of form.getAll(key)) {
                if (typeof value !== 'string' || !looksSensitive(value)) continue
                // Android may prepend the page title to the URL in text.
                for (const token of value.split(/\s+/)) {
                    if (looksSensitive(token)) candidates.add(token)
                }
            }
        }
        const [callback] = candidates
        if (candidates.size !== 1 || !validCallback(callback)) return null

        const response = await fetch(control + '/auth/control/api/oauth/share', {
            method: 'POST',
            credentials: 'include',
            redirect: 'error',
            referrerPolicy: 'no-referrer',
            cache: 'no-store',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ callback }),
            signal: AbortSignal.timeout(15000),
        })
        if (!response.ok) return null
        const result = await response.json()
        if (typeof result?.id !== 'string' || !result.id.trim()) return null
        return control + '/auth/control/#oauth'
    } catch {
        // Never log the input, parser exception or server response.
        return null
    }
}

export function oauthShareError(language: string): Response {
    const messages: Record<string, string> = {
        en: 'Could not hand off this sign-in link. Check that OAuth sharing is configured and the sign-in request is still pending.',
        zh: '无法转交此登录链接。请确认已配置 OAuth 分享，并且登录请求仍在等待确认。',
        ja: 'ログインリンクを転送できませんでした。OAuth 共有の設定とログイン要求が保留中かどうかを確認してください。',
        ru: 'Не удалось передать ссылку для входа. Проверьте настройки передачи OAuth и убедитесь, что запрос ещё ожидает подтверждения.',
    }
    return new Response(messages[language.split('-')[0]] ?? messages.en, {
        status: 400,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
    })
}
