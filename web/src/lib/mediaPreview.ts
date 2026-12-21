// Versioned Hub tickets only. External URLs and full-size viewers keep the original.
function isTicket(url: string) {
    return /\/api\/media\/[A-Za-z0-9_-]{43}$/.test(url)
}

export function thumbnailProps(url: string) {
    if (!isTicket(url)) return
    const pixels = Math.min(globalThis.innerWidth || 768, 768) * (globalThis.devicePixelRatio || 1)
    const width = pixels <= 768 ? 768 : pixels <= 1280 ? 1280 : 1920
    // Keep natural dimensions for tiny generated icons.
    return { srcSet: url + '?preview=' + width + ' 1x' }
}

export function videoPoster(url: string) {
    return isTicket(url) ? url + '?preview=poster' : undefined
}
