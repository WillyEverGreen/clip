import type { Context } from 'hono'
import type { Env } from '../lib/types'
import { getEntry } from '../lib/kv'
import { verifyCode } from '../lib/crypto'
import { checkRateLimit, getClientIp } from '../lib/rateLimit'

// ── POST /api/entry/:slug/verify ──────────────────────────────────────────────
// Used by the Edit page to check the edit code before showing the edit form.

export async function handleVerify(c: Context<{ Bindings: Env }>) {
  const slug = c.req.param('slug') ?? ''
  if (!slug) return c.json({ valid: false }, 200)

  const ip = getClientIp(c.req.raw)
  const rl = await checkRateLimit(c.env.PASTE_KV, 'verify', ip, slug)
  if (rl.limited) {
    return c.json({ error: 'rate_limited', retryAfter: rl.retryAfter }, 429, { 'Retry-After': String(rl.retryAfter ?? 120) })
  }

  let body: { editCode?: unknown } | null
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'invalid_json' }, 400)
  }

  const editCode = body?.editCode
  if (typeof editCode !== 'string' || !editCode) return c.json({ valid: false }, 200)

  const entry = await getEntry(c.env.PASTE_KV, slug)
  if (!entry)  return c.json({ valid: false }, 200)
  if (!entry.isPermanent && Date.now() > entry.expiresAt) return c.json({ valid: false }, 200)

  const pepper = c.env.APP_PEPPER
  if (!pepper) return c.json({ error: 'server_misconfigured' }, 500)
  const valid  = await verifyCode(
    editCode,
    entry.editCodeSalt,
    pepper,
    entry.editCodeHash,
  )


  return c.json({ valid })
}
