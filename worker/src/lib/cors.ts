import { cors } from 'hono/cors'

/** The site itself, its Pages previews, and local development. Compares host names, never substrings of the origin. */
export function isAllowedOrigin(origin: string, configuredOrigin?: string): boolean {
  if (!origin) return false
  if (origin === configuredOrigin) return true
  let url: URL
  try { url = new URL(origin) } catch { return false }
  const host = url.hostname
  if (host === 'localhost' || host === '127.0.0.1') return true
  return url.protocol === 'https:' && (host.endsWith('.pages.dev') || host.endsWith('.foo.ng'))
}

/**
 * Flexible CORS — allows local development and production Pages domain.
 */
export function strictCors(configuredOrigin?: string) {
  return cors({
    origin: (reqOrigin) => {
      if (!reqOrigin) return configuredOrigin || '*'
      if (isAllowedOrigin(reqOrigin, configuredOrigin)) return reqOrigin
      return configuredOrigin || '*'
    },
    allowMethods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowHeaders: [
      'Content-Type',
      'Authorization',
      'x-password',
      'x-pass',
      'x-manage-token',
      'x-auth-hash',
      'Range',
      'If-None-Match',
      'Cache-Control',
      'Pragma',
      'Accept',
      'Origin',
      'X-Requested-With',
    ],
    exposeHeaders: ['ETag', 'Content-Disposition', 'Content-Length', 'Content-Range', 'Accept-Ranges', 'Retry-After'],
    maxAge: 86400, // 24h preflight cache
  })
}
