const defaultOrigin = 'https://app.askgogo.in'

export function googleOAuthOrigin(): string | null {
  const configured = process.env.GOGO_GOOGLE_OAUTH_ORIGIN
  if (configured === undefined) return defaultOrigin
  try {
    const url = new URL(configured)
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.pathname !== '/' ||
      url.search || url.hash || url.origin === defaultOrigin || /^[0-9.]+$/.test(url.hostname) || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(url.hostname)) return null
    return url.origin
  } catch {
    return null
  }
}

// Preserve existing production state signatures and bind every explicitly
// configured deployment's state to its own OAuth origin.
export function googleOAuthStateKey(secret: string): string {
  const origin = googleOAuthOrigin()
  if (!secret || !origin) return ''
  return origin === defaultOrigin ? secret : secret + '\0google-oauth-origin\0' + origin
}
