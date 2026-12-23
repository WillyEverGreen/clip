/**
 * KV-based per-IP, per-endpoint rate limiter with per-slug support.
 * Keys auto-expire (TTL = 120s) — no manual cleanup needed.
 */

interface LimitConfig {
  max: number
  window: number // seconds
}

const LIMITS: Record<string, LimitConfig> = {
  create: { max: 10, window: 120 }, // 10 creates / 2 min / IP
  patch:  { max: 30, window: 120 }, // 30 edits   / 2 min / IP (global)
  'patch:slug': { max: 10, window: 120 }, // 10 edits / 2 min / IP / slug
  verify: { max: 20, window: 120 }, // 20 edit-code checks / 2 min / IP / slug (codes can be 4 characters, so guessing must be slow)
  'live:auth': { max: 20, window: 120 }, // 20 wrong room passwords / 2 min / IP / room
  'live:new': { max: 30, window: 120 }, // 30 reserved pad names / 2 min / IP (the page makes its own name when refused)
  delete: { max: 20, window: 120 }, // 20 deletes / 2 min / IP
  'big:start': { max: 6, window: 120 }, // 6 large-file uploads started / 2 min / IP
  'big:dl': { max: 20, window: 120 }, // 20 large-file download requests / 2 min / IP (the storage plan has a daily download allowance)
  'beam:ice': { max: 60, window: 120 }, // 60 ICE server lookups / 2 min / IP
  'beam:lobby': { max: 240, window: 120 }, // 240 nearby-lobby connections / 2 min / IP (a campus can sit behind one IP)
  'beam:join': { max: 40, window: 120 }, // 40 Beam PIN joins / 2 min / IP (slows PIN guessing; room for a class behind one NAT)
}

/** Whether the limit is already used up, without counting this request (pair with checkRateLimit on failures only). */
export async function isRateLimited(kv: KVNamespace, endpoint: keyof typeof LIMITS, ip: string, slug?: string): Promise<boolean> {
  try {
    const config = LIMITS[endpoint]
    if (!config || !kv) return false
    const raw = await kv.get(slug ? `ratelimit:${endpoint}:${ip}:${slug}` : `ratelimit:${endpoint}:${ip}`)
    return (raw ? parseInt(raw, 10) : 0) >= config.max
  } catch {
    return false
  }
}

export interface RateLimitResult {
  limited: boolean
  retryAfter?: number
}

export async function checkRateLimit(
  kv: KVNamespace,
  endpoint: keyof typeof LIMITS,
  ip: string,
  slug?: string,
): Promise<RateLimitResult> {
  try {
    const config = LIMITS[endpoint]
    if (!config || !kv) return { limited: false }

    const kvKey = slug ? `ratelimit:${endpoint}:${ip}:${slug}` : `ratelimit:${endpoint}:${ip}`
    const raw   = await kv.get(kvKey)
    const count = raw ? parseInt(raw, 10) : 0

    if (count >= config.max) {
      return { limited: true, retryAfter: config.window }
    }

    // Expiration TTL in Cloudflare KV must be >= 60 seconds
    await kv.put(kvKey, String(count + 1), { expirationTtl: 120 })
    return { limited: false }
  } catch (err) {
    console.error('Rate limit KV error:', err)
    return { limited: false }
  }
}

// Extract client IP from Cloudflare request headers
export function getClientIp(request: Request): string {
  return (
    request.headers.get('CF-Connecting-IP') ??
    request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ??
    'unknown'
  )
}
