import { Hono, type Context } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import type { Env, FileItem } from './lib/types'
import { securityHeaders } from './lib/headers'
import { isAllowedOrigin, strictCors } from './lib/cors'
import { ZipBuilder, bytesResponse, contentDisposition, isActiveContent, isLiveFileId, safeMime } from './lib/files'
import { handleCreate } from './handlers/create'
import { handleRead, handleReadFile, handleReadRaw } from './handlers/read'
import { handleVerify } from './handlers/verify'
import { handleUpdate } from './handlers/update'
import { handleRemove } from './handlers/remove'
import { generateLiveSlug, isReserved } from './lib/slug'
import { entryExists, getEntry, putFileKV, getFileKV, deleteFileKV } from './lib/kv'

import { handleAdminList, handleAdminDelete, handleAdminPurgeAll, handleAdminLiveRooms, handleAdminDeleteLiveRoom } from './handlers/admin'
import { handleAnalyticsEvent, handleAdminAnalytics, handleAdminExcludedIps, handleAdminDetectedIp } from './handlers/analytics'
import { handleReadZip } from './handlers/zip'
import { getMimeType, validateMime } from './lib/mime'
import { strToU8 } from 'fflate'
import { isEncryptedFileBuffer, decryptFileArrayBuffer, isEncrypted, decryptContent } from './lib/crypto'
import { BEAM_PIN_RE, extractTurnRelays, generateBeamPin, meteredHost } from './lib/beam'
import { lobbyGroupForIp } from './lib/beamLobby'
import { checkRateLimit, getClientIp, isRateLimited } from './lib/rateLimit'
import { handleBigStart, handleBigSign, handleBigComplete, handleBigInfo, handleBigDownload, handleBigDelete, sweepBigFiles } from './handlers/big'
import { handleNineAiIndex, handleNineAiInstall, handleNineAiAsk, handleNineAiHealth } from './9ai/index'

// Re-export Durable Object so wrangler can register it
export { ClipRoom } from './durable/ClipRoom'
export { BeamRoom } from './durable/BeamRoom'
export { BeamLobby } from './durable/BeamLobby'
export { BigUploadStore } from './durable/BigUploadStore'
export { AnalyticsStore } from './durable/AnalyticsStore'

const app = new Hono<{ Bindings: Env }>()

// ── Global middleware ─────────────────────────────────────────────────────────

app.use('*', securityHeaders())
app.use('*', (c, next) => strictCors(c.env.FRONTEND_ORIGIN)(c, next))

// ── Global Error Handler ──────────────────────────────────────────────────────

app.onError((err, c) => {
  console.error('Worker global error:', err)
  return c.json({ error: 'internal_error', message: 'Something went wrong on the server. Please try again.' }, 500)
})

// ── Routes ────────────────────────────────────────────────────────────────────

// Quote proxy: the upstream Quotes API only allows an origin allowlist for browsers,
// so we fetch server-side (no Origin header) and hand the browser a tiny JSON payload.
const QUOTES_API = 'https://quotes-api-ruddy.vercel.app/quotes/random'
app.get('/api/quote', async (c) => {
  try {
    const res = await fetch(QUOTES_API, { signal: AbortSignal.timeout(4000) })
    if (!res.ok) return c.json({ error: 'quote_unavailable' }, 502)
    const json = await res.json() as { data?: { text?: unknown; author?: unknown } }
    const text = typeof json?.data?.text === 'string' ? json.data.text : ''
    if (!text) return c.json({ error: 'quote_unavailable' }, 502)
    const author = typeof json.data?.author === 'string' && json.data.author ? json.data.author : 'Unknown'
    c.header('Cache-Control', 'no-store')
    return c.json({ text, author })
  } catch {
    return c.json({ error: 'quote_unavailable' }, 502)
  }
})

// Create
app.post('/api/entry',                handleCreate)

// Analytics beacon
app.post('/api/analytics/event',      handleAnalyticsEvent)

// ── 9ai Gateway ─────────────────────────────────────────────────────────────
app.get('/9ai', handleNineAiIndex)
app.post('/9ai', handleNineAiAsk)
app.get('/9ai/health', handleNineAiHealth)
app.get('/api/9ai/health', handleNineAiHealth)
app.post('/9ai/ask', handleNineAiAsk)
app.post('/api/9ai/ask', handleNineAiAsk)
app.get('/9ai/:token', handleNineAiInstall)
app.post('/9ai/:token', handleNineAiAsk)
app.get('/api/9ai/:token', handleNineAiInstall)
app.post('/api/9ai/:token', handleNineAiAsk)

// Read (Short CLI routes)
app.get('/r/:slug',                 handleReadRaw)
app.get('/z/:slug',                 handleReadZip)
app.get('/f/:slug',                 handleReadFile)

// Read (Standard routes)
app.get('/raw/:slug',                 handleReadRaw)
app.get('/:slug/raw',                 handleReadRaw)
app.get('/zip/:slug',                 handleReadZip)
app.get('/api/entry/:slug/raw',       handleReadRaw)
app.get('/api/entry/:slug/zip',       handleReadZip)
app.get('/api/entry/:slug',           handleRead)
app.get('/api/entry/:slug/file',      handleReadFile)

// SSE — real-time update stream (proxied to ClipRoom Durable Object)
app.get('/api/entry/:slug/events', async (c) => {
  if (!c.env.CLIP_DO) return c.json({ error: 'sse_unavailable' }, 503)
  const slug = c.req.param('slug') ?? ''
  if (!slug) return c.json({ error: 'not_found' }, 404)
  const id  = c.env.CLIP_DO.idFromName(slug)
  const obj = c.env.CLIP_DO.get(id)
  // Forward the raw request; the DO manages the stream lifetime
  const res = await obj.fetch(
    new Request(`https://clip-do/room/${slug}/events`, {
      method:  'GET',
      headers: c.req.raw.headers,
    }),
  )
  const headers = new Headers(res.headers)
  const reqOrigin = c.req.header('Origin') || ''
  const allowedOrigin = isAllowedOrigin(reqOrigin, c.env.FRONTEND_ORIGIN)
    ? reqOrigin
    : (c.env.FRONTEND_ORIGIN || '*')
  headers.set('Access-Control-Allow-Origin', allowedOrigin)
  headers.set('Cache-Control', 'no-cache, no-transform')
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  })
})

// Verify edit code
app.post('/api/entry/:slug/verify',   handleVerify)

// Update
app.patch('/api/entry/:slug',         handleUpdate)

// Delete
app.delete('/api/entry/:slug',        handleRemove)

// Admin
app.get('/api/admin/entries',         handleAdminList)
app.delete('/api/admin/entry/:slug',  handleAdminDelete)
app.delete('/api/admin/purge',        handleAdminPurgeAll)
app.get('/api/admin/live-rooms',      handleAdminLiveRooms)
app.delete('/api/admin/live/:slug',   handleAdminDeleteLiveRoom)
app.get('/api/admin/analytics',             handleAdminAnalytics)
app.get('/api/admin/analytics/excluded-ips', handleAdminExcludedIps)
app.post('/api/admin/analytics/excluded-ips', handleAdminExcludedIps)
app.get('/api/admin/analytics/detected-ip',  handleAdminDetectedIp)

// ── Live Pad Authentication Helper ───────────────────────────────────────────
interface LiveRoomStatePayload {
  isProtected?: boolean
  salt?: string
  text?: string
  totalFileSize?: number
  fileCount?: number
  files?: Array<{ id: string; fileName?: string }>
}

async function verifyLiveRoomAuth(c: Context<{ Bindings: Env }>, slug: string): Promise<{ authorized: boolean; state?: LiveRoomStatePayload }> {
  if (!c.env.CLIP_DO) return { authorized: true }
  const id = c.env.CLIP_DO.idFromName(slug)
  const obj = c.env.CLIP_DO.get(id)
  const res = await obj.fetch(`https://clip-do/room/${slug}/live-state`)
  if (!res.ok) return { authorized: true }
  const data = await res.json() as LiveRoomStatePayload
  if (!data?.isProtected) return { authorized: true, state: data }

  const authHeader = c.req.header('x-auth-hash')
  const pass = c.req.header('x-password') || c.req.header('x-pass') || c.req.query('password') || c.req.query('pass') || c.req.query('p')
  
  if (!authHeader && !(pass && data.salt)) return { authorized: false, state: data }

  // Only wrong passwords count, so working in a room never runs into the limit
  const ip = getClientIp(c.req.raw)
  if (await isRateLimited(c.env.PASTE_KV, 'live:auth', ip, slug)) return { authorized: false, state: data }

  const sha256 = async (text: string) => {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
    return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('')
  }
  // What the page sends, then the older format without a separator
  const hashes = authHeader ? [authHeader] : [await sha256(`${pass}:${data.salt}`), await sha256(`${data.salt}${pass}`)]
  for (const hash of hashes) {
    const authRes = await obj.fetch(`https://clip-do/room/${slug}/live-state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hash }),
    })
    if (authRes.ok) {
      const authedData = await authRes.json().catch(() => data) as LiveRoomStatePayload
      return { authorized: true, state: authedData }
    }
  }

  await checkRateLimit(c.env.PASTE_KV, 'live:auth', ip, slug)
  return { authorized: false, state: data }
}

// ── Live Pad Real-Time Routes ──────────────────────────────────────────────────

// Generate a guaranteed-unique, cryptographically secure slug for a new Live Pad room.
// The slug is atomically reserved in KV so it can never be handed out twice.
app.get('/api/live/new-slug', async (c) => {
  const KV_TTL_30D = 86_400 * 30 // 30 days — covers any reasonable session lifetime
  const MAX_ATTEMPTS = 8

  const limit = await checkRateLimit(c.env.PASTE_KV, 'live:new', getClientIp(c.req.raw))
  if (limit.limited) return c.json({ error: 'rate_limited', retryAfter: limit.retryAfter }, 429, { 'Retry-After': String(limit.retryAfter ?? 120) })

  for (let i = 0; i < MAX_ATTEMPTS; i++) {
    const candidate = generateLiveSlug()

    // 1. Never collide with reserved route segments
    if (isReserved(candidate)) continue

    // 2. Never collide with an existing paste in KV
    if (await entryExists(c.env.PASTE_KV, candidate)) continue

    // 3. Never collide with a previously claimed Live Pad room
    const liveKey = `live:reserved:${candidate}`
    const existing = await c.env.PASTE_KV.get(liveKey)
    if (existing !== null) continue

    // 4. Atomically claim the slug and register initial live room record
    const now = Date.now()
    const expiresAt = now + 86_400 * 1000
    const meta = {
      slug: candidate,
      createdAt: now,
      updatedAt: now,
      expiresAt,
      isProtected: false,
      fileCount: 0,
      totalFileSize: 0,
      textLength: 0,
      peers: 0,
    }
    await c.env.PASTE_KV.put(liveKey, '1', { expirationTtl: KV_TTL_30D })
    await c.env.PASTE_KV.put(`live_room:${candidate}`, JSON.stringify(meta), {
      expirationTtl: 86_400,
      metadata: meta,
    })

    return c.json({ slug: candidate }, 200, { 'Cache-Control': 'no-store' })
  }

  // Astronomically unlikely (10^15 combinations) — only reachable if KV is saturated
  return c.json({ error: 'slug_exhausted' }, 503)
})

// WebSocket upgrade connection for real-time live typing & file events
app.get('/api/live/:slug/ws', async (c) => {
  if (!c.env.CLIP_DO) return c.json({ error: 'live_unavailable' }, 503)
  const slug = c.req.param('slug') ?? ''
  if (!slug) return c.json({ error: 'not_found' }, 404)
  const id  = c.env.CLIP_DO.idFromName(slug)
  const obj = c.env.CLIP_DO.get(id)
  return obj.fetch(c.req.raw)
})

// Fetch initial state for Live Pad (auto-seeds from KV if fresh)
app.get('/api/live/:slug', async (c) => {
  if (!c.env.CLIP_DO) return c.json({ error: 'live_unavailable' }, 503)
  const slug = c.req.param('slug') ?? ''
  if (!slug) return c.json({ error: 'not_found' }, 404)
  const id  = c.env.CLIP_DO.idFromName(slug)
  const obj = c.env.CLIP_DO.get(id)
  const res = await obj.fetch(`https://clip-do/room/${slug}/live-state`)
  let data = await res.json() as { text: string; files: FileItem[]; peers: number; isProtected?: boolean; salt?: string }

  // Auto-seed from PASTE_KV if room is brand new & unseeded
  if (!data.isProtected && (!data.text || data.text === '') && (!data.files || data.files.length === 0)) {
    const entry = await getEntry(c.env.PASTE_KV, slug)
    if (entry && ((!entry.isPermanent && Date.now() <= entry.expiresAt) || entry.isPermanent)) {
      const seedRes = await obj.fetch(`https://clip-do/room/${slug}/seed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: entry.content || '',
          files: entry.files || [],
          // An untouched copy goes when the clip goes
          copyOf: { expiresAt: entry.expiresAt },
          filesExpireAt: entry.fileExpiresAt,
        }),
      })
      if (seedRes.ok) {
        const refreshed = await obj.fetch(`https://clip-do/room/${slug}/live-state`)
        data = await refreshed.json()
      }
    }
  }

  return c.json(data, 200, {
    'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
  })
})

// Authenticated state fetch for password-protected Live Pad
app.post('/api/live/:slug/auth', async (c) => {
  if (!c.env.CLIP_DO) return c.json({ error: 'live_unavailable' }, 503)
  const slug = c.req.param('slug') ?? ''
  if (!slug) return c.json({ error: 'not_found' }, 404)
  const ip = getClientIp(c.req.raw)
  if (await isRateLimited(c.env.PASTE_KV, 'live:auth', ip, slug)) return c.json({ error: 'rate_limited', retryAfter: 120 }, 429, { 'Retry-After': '120' })
  const body = await c.req.json().catch(() => ({}))
  const id  = c.env.CLIP_DO.idFromName(slug)
  const obj = c.env.CLIP_DO.get(id)
  const res = await obj.fetch(`https://clip-do/room/${slug}/live-state`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (res.status === 401) await checkRateLimit(c.env.PASTE_KV, 'live:auth', ip, slug)
  const data = await res.json()
  return c.json(data, res.status as ContentfulStatusCode, {
    'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
  })
})

// Update room password protection / security
app.post('/api/live/:slug/security', async (c) => {
  if (!c.env.CLIP_DO) return c.json({ error: 'live_unavailable' }, 503)
  const slug = c.req.param('slug') ?? ''
  if (!slug) return c.json({ error: 'not_found' }, 404)
  const ip = getClientIp(c.req.raw)
  if (await isRateLimited(c.env.PASTE_KV, 'live:auth', ip, slug)) return c.json({ error: 'rate_limited', retryAfter: 120 }, 429, { 'Retry-After': '120' })
  const body = await c.req.json().catch(() => ({}))
  const id  = c.env.CLIP_DO.idFromName(slug)
  const obj = c.env.CLIP_DO.get(id)

  // If caller provided currentPassword, automatically compute currentHash
  if (body && !body.currentHash && (body.currentPassword || c.req.header('x-password'))) {
    const curPass = body.currentPassword || c.req.header('x-password')
    try {
      const stateRes = await obj.fetch(`https://clip-do/room/${slug}/live-state`)
      if (stateRes.ok) {
        const stateData = await stateRes.json() as { salt?: string }
        if (stateData?.salt) {
          const enc = new TextEncoder()
          const buf = await crypto.subtle.digest('SHA-256', enc.encode(`${curPass}:${stateData.salt}`))
          body.currentHash = Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('')
        }
      }
    } catch { /* ignore */ }
  }

  if (body && !body.authHash && body.newHash) {
    body.authHash = body.newHash
  }

  const res = await obj.fetch(`https://clip-do/room/${slug}/security`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (res.status === 403) await checkRateLimit(c.env.PASTE_KV, 'live:auth', ip, slug)
  const data = await res.json()
  return c.json(data, res.status as ContentfulStatusCode)
})

// Explicit seed endpoint from frontend
app.post('/api/live/:slug/seed', async (c) => {
  if (!c.env.CLIP_DO) return c.json({ error: 'live_unavailable' }, 503)
  const slug = c.req.param('slug') ?? ''
  if (!slug) return c.json({ error: 'not_found' }, 404)

  const authCheck = await verifyLiveRoomAuth(c, slug)
  if (!authCheck.authorized) {
    return c.json({ error: 'unauthorized', message: 'Password required to add content to this private room.' }, 401)
  }

  const { text, files } = (await c.req.json().catch(() => null) ?? {}) as { text?: unknown; files?: unknown }
  const id  = c.env.CLIP_DO.idFromName(slug)
  const obj = c.env.CLIP_DO.get(id)
  const res = await obj.fetch(`https://clip-do/room/${slug}/seed`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, files }),
  })
  const data = await res.json()
  return c.json(data, res.status as ContentfulStatusCode)
})

// Append shared text into an existing Live Pad (auth-protected if room is locked)
app.post('/api/live/:slug/append', async (c) => {
  if (!c.env.CLIP_DO) return c.json({ error: 'live_unavailable' }, 503)
  const slug = c.req.param('slug') ?? ''
  if (!slug) return c.json({ error: 'not_found' }, 404)

  const authCheck = await verifyLiveRoomAuth(c, slug)
  if (!authCheck.authorized) {
    return c.json({ error: 'unauthorized', message: 'Password required to modify this private room.' }, 401)
  }

  const body = await c.req.json().catch(() => ({}))
  const obj = c.env.CLIP_DO.get(c.env.CLIP_DO.idFromName(slug))
  const res = await obj.fetch(`https://clip-do/room/${slug}/append`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const data = await res.json()
  return c.json(data, res.status as ContentfulStatusCode)
})

// Upload a live file/image
app.post('/api/live/:slug/upload', async (c) => {
  if (!c.env.CLIP_DO) return c.json({ error: 'live_unavailable' }, 503)
  const slug = c.req.param('slug') ?? ''
  if (!slug) return c.json({ error: 'not_found' }, 404)

  const authCheck = await verifyLiveRoomAuth(c, slug)
  if (!authCheck.authorized) {
    return c.json({ error: 'unauthorized', message: 'Password required to upload files to this private room.' }, 401)
  }

  let form: FormData
  try {
    form = await c.req.formData()
  } catch {
    return c.json({ error: 'invalid_form' }, 400)
  }

  const rawFile = form.get('file') as File | null
  if (!rawFile || typeof rawFile.arrayBuffer !== 'function') {
    return c.json({ error: 'missing_file' }, 400)
  }

  if (rawFile.size > 25 * 1024 * 1024) {
    return c.json({ error: 'file_too_large' }, 400)
  }

  // Enforce room-level cumulative storage ceiling (100 MB or 30 files)
  const currentTotal = authCheck.state?.totalFileSize || 0
  const currentCount = authCheck.state?.fileCount || 0
  if (currentCount >= 30 || currentTotal + rawFile.size > 100 * 1024 * 1024) {
    return c.json({ error: 'room_storage_limit_exceeded', message: 'Room has reached maximum storage limit (100 MB or 30 files).' }, 400)
  }

  // Validate MIME magic bytes (skip if client-side encrypted container)
  let isEncrypted = false
  try {
    const slice = await rawFile.slice(0, 4).arrayBuffer()
    const bytes = new Uint8Array(slice)
    isEncrypted = bytes[0] === 0x45 && bytes[1] === 0x4E && bytes[2] === 0x43 && bytes[3] === 0x31
  } catch { /* ignore */ }

  if (!isEncrypted && !(await validateMime(rawFile))) {
    return c.json({ error: 'mime_mismatch', message: 'File contents do not match declared MIME type.' }, 400)
  }

  const cleanBase = (rawFile.name || 'file').split(/[/\\]/).pop() || 'file'
  const safeName = cleanBase.replace(/["\r\n]/g, '_').slice(0, 128)

  const fileId = `live_${Date.now()}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`
  const fileBuffer = await rawFile.arrayBuffer()
  const TTL_24H = 86_400

  await putFileKV(c.env.PASTE_KV, slug, fileBuffer, TTL_24H, fileId)

  const inferredMime = (!rawFile.type || rawFile.type === 'application/octet-stream')
    ? getMimeType(safeName)
    : rawFile.type

  const fileItem = {
    id: fileId,
    fileName: safeName,
    fileMime: inferredMime || 'application/octet-stream',
    fileSize: rawFile.size,
  }

  const id = c.env.CLIP_DO.idFromName(slug)
  const obj = c.env.CLIP_DO.get(id)
  await obj.fetch(`https://clip-do/room/${slug}/live-file`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ file: fileItem }),
  })

  return c.json({ ok: true, file: fileItem }, 200, {
    'Cache-Control': 'no-store',
  })
})

// Delete a single live file
app.delete('/api/live/:slug/file/:fileId', async (c) => {
  if (!c.env.CLIP_DO) return c.json({ error: 'live_unavailable' }, 503)
  const slug   = c.req.param('slug') ?? ''
  const fileId = c.req.param('fileId') ?? ''
  if (!slug || !fileId) return c.json({ error: 'not_found' }, 404)

  const authCheck = await verifyLiveRoomAuth(c, slug)
  if (!authCheck.authorized) {
    return c.json({ error: 'unauthorized', message: 'Password required to delete files from this private room.' }, 401)
  }

  // A pad opened from a clip lists the clip's own files: here they only leave the pad. The clip's edit code deletes them.
  if (isLiveFileId(fileId)) await deleteFileKV(c.env.PASTE_KV, slug, fileId)

  const id = c.env.CLIP_DO.idFromName(slug)
  const obj = c.env.CLIP_DO.get(id)
  await obj.fetch(`https://clip-do/room/${slug}/live-file/${encodeURIComponent(fileId)}`, {
    method: 'DELETE',
  })

  return c.json({ ok: true })
})

// Batch delete files from Live Pad
app.post('/api/live/:slug/files/delete', async (c) => {
  if (!c.env.CLIP_DO) return c.json({ error: 'live_unavailable' }, 503)
  const slug = c.req.param('slug') ?? ''
  if (!slug) return c.json({ error: 'not_found' }, 404)

  const authCheck = await verifyLiveRoomAuth(c, slug)
  if (!authCheck.authorized) {
    return c.json({ error: 'unauthorized', message: 'Password required to delete files from this private room.' }, 401)
  }

  const body = await c.req.json().catch(() => ({})) as { fileIds?: unknown[] }
  const fileIds = Array.isArray(body?.fileIds) ? body.fileIds.filter((id): id is string => typeof id === 'string').slice(0, 200) : []
  if (fileIds.length === 0) {
    return c.json({ error: 'missing_file_ids' }, 400)
  }

  // Delete the pad's own binaries from KV (never a clip's files, see above)
  for (const fileId of fileIds) {
    if (isLiveFileId(fileId)) await deleteFileKV(c.env.PASTE_KV, slug, fileId)
  }

  // Notify DO
  const id = c.env.CLIP_DO.idFromName(slug)
  const obj = c.env.CLIP_DO.get(id)
  await obj.fetch(`https://clip-do/room/${slug}/live-files-delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fileIds }),
  })

  return c.json({ ok: true, deletedCount: fileIds.length })
})

// Stream/View live file binary
app.get('/api/live/:slug/file/:fileId', async (c) => {
  const slug   = c.req.param('slug') ?? ''
  const fileId = c.req.param('fileId') ?? ''
  if (!slug || !fileId) return c.json({ error: 'not_found' }, 404)

  const authCheck = await verifyLiveRoomAuth(c, slug)
  if (!authCheck.authorized) {
    return c.text('Error: This file belongs to a protected Live Pad. Please authenticate or provide ?pass=<password>.\n', 401)
  }

  const fileData = await getFileKV(c.env.PASTE_KV, slug, fileId)
  if (!fileData) return c.json({ error: 'not_found' }, 404)

  const requestedName = c.req.query('name') || fileId
  const mime = safeMime(c.req.query('mime') || getMimeType(requestedName))

  // The type comes from the link, so a page or script must never open as one: those are only ever downloads
  return bytesResponse(c.req.raw, fileData, {
    'Content-Type':        mime,
    'Content-Disposition': contentDisposition(isActiveContent(mime) ? 'attachment' : 'inline', requestedName),
    'Cache-Control':       'no-cache, must-revalidate',
    'Pragma':              'no-cache',
  })
})

// Live Pad ZIP archive download
app.get('/api/live/:slug/zip', async (c) => {
  if (!c.env.CLIP_DO) return c.json({ error: 'live_unavailable' }, 503)
  const slug = c.req.param('slug') ?? ''
  if (!slug) return c.json({ error: 'not_found' }, 404)

  const authCheck = await verifyLiveRoomAuth(c, slug)
  if (!authCheck.authorized) {
    return c.text('Error: This Live Pad is password protected. Please provide ?pass=<password> or authenticate via web interface.\n', 401)
  }

  const data = authCheck.state || {}
  const password = c.req.header('x-password') || c.req.header('x-pass') || c.req.query('password') || c.req.query('pass') || c.req.query('p')
  const zip = new ZipBuilder()

  if (data.text) {
    let textToZip = data.text
    if (password && isEncrypted(data.text)) {
      const decText = await decryptContent(data.text, password)
      if (decText !== null) textToZip = decText
    }
    zip.add(`${slug}.txt`, strToU8(textToZip))
  }

  const MAX_ZIP_SIZE_MB = 25
  let totalFileSize = 0

  if (Array.isArray(data.files)) {
    for (const file of data.files) {
      const buf = await getFileKV(c.env.PASTE_KV, slug, file.id)
      if (buf) {
        totalFileSize += buf.byteLength
        if (totalFileSize > MAX_ZIP_SIZE_MB * 1024 * 1024) {
          return c.json({ error: 'zip_too_large' }, 413)
        }

        let fileBytes: ArrayBuffer | Uint8Array = buf
        let name = file.fileName || file.id

        if (password && isEncryptedFileBuffer(buf)) {
          const dec = await decryptFileArrayBuffer(buf, password)
          if (dec) {
            fileBytes = dec.buffer
            name = dec.fileName
          }
        }

        zip.add(name, fileBytes instanceof Uint8Array ? fileBytes : new Uint8Array(fileBytes), file.id)
      }
    }
  }

  if (zip.size === 0) zip.add(`${slug}.txt`, strToU8(''))

  const zipped = zip.build()
  return new Response(zipped, {
    headers: {
      'Content-Type':        'application/zip',
      'Content-Disposition': `attachment; filename="${slug}-live.zip"`,
      'Cache-Control':       'no-cache, must-revalidate',
      'Pragma':              'no-cache',
    },
  })
})

// ── Clip Beam signalling ─────────────────────────────────────────────────────
// WebSocket to a BeamRoom DO that relays WebRTC SDP/ICE between two browsers. File bytes never
// come here. No `pin` = a sender opening a room (the worker picks a free PIN); `?pin=` = a receiver.
app.get('/api/beam/ws', async (c) => {
  if (!c.env.BEAM_DO) return c.json({ error: 'beam_unavailable' }, 503)
  if (c.req.header('Upgrade')?.toLowerCase() !== 'websocket') {
    return c.json({ error: 'expected_websocket' }, 426)
  }
  const name = c.req.query('name') ?? ''
  const resume = c.req.query('resume') === '1' ? '1' : '0'
  const roomRequest = (pin: string, role: 'sender' | 'receiver', token = '') =>
    c.env.BEAM_DO.get(c.env.BEAM_DO.idFromName(pin)).fetch(
      new Request(`https://beam-do/ws?role=${role}&pin=${pin}&name=${encodeURIComponent(name.slice(0, 100))}&token=${encodeURIComponent(token)}&resume=${resume}`, { headers: c.req.raw.headers }),
    )

  const pin = c.req.query('pin')
  const token = c.req.query('token')
  if (pin !== undefined && token) {
    // A sender taking its room back after a dropped connection
    if (!BEAM_PIN_RE.test(pin)) return c.json({ error: 'invalid_pin' }, 400)
    return roomRequest(pin, 'sender', token.slice(0, 100))
  }
  if (pin !== undefined) {
    if (!BEAM_PIN_RE.test(pin)) return c.json({ error: 'invalid_pin' }, 400)
    const limit = await checkRateLimit(c.env.PASTE_KV, 'beam:join', getClientIp(c.req.raw))
    if (limit.limited) return c.json({ error: 'rate_limited', retryAfter: limit.retryAfter }, 429)
    return roomRequest(pin, 'receiver')
  }

  for (let i = 0; i < 8; i++) {
    const res = await roomRequest(generateBeamPin(), 'sender')
    if (res.status !== 409) return res
  }
  return c.json({ error: 'pin_exhausted' }, 503)
})

// Clip Beam connection helpers. Always STUN; hands out short-lived relay credentials when either
// Cloudflare Realtime TURN (`TURN_KEY_ID` + `TURN_API_TOKEN`) or Metered.ca (`METERED_APP` +
// `METERED_API_KEY`) is configured. Without keys (or on upstream failure) it quietly returns STUN only.
const STUN_SERVERS = [{ urls: 'stun:stun.cloudflare.com:3478' }, { urls: 'stun:stun.l.google.com:19302' }]
app.get('/api/beam/ice', async (c) => {
  c.header('Cache-Control', 'no-store')
  const limit = await checkRateLimit(c.env.PASTE_KV, 'beam:ice', getClientIp(c.req.raw))
  if (limit.limited) return c.json({ iceServers: STUN_SERVERS, turn: false }, 200)

  const keyId = c.env.TURN_KEY_ID
  const token = c.env.TURN_API_TOKEN
  if (keyId && token) {
    try {
      const res = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl: 4 * 3600 }),
        signal: AbortSignal.timeout(3000),
      })
      if (!res.ok) throw new Error(`turn ${res.status}`)
      const relays = extractTurnRelays(await res.json())
      if (relays.length === 0) throw new Error('no turn credentials')
      return c.json({ iceServers: [...STUN_SERVERS, ...relays], turn: true })
    } catch (err) {
      console.error('beam cf turn error:', err)
    }
  }

  const mHost = meteredHost(c.env.METERED_APP)
  const mKey = c.env.METERED_API_KEY
  if (mHost && mKey) {
    try {
      const res = await fetch(`https://${mHost}/api/v1/turn/credentials?apiKey=${encodeURIComponent(mKey)}`, {
        signal: AbortSignal.timeout(3000),
      })
      if (!res.ok) throw new Error(`metered ${res.status}`)
      const relays = extractTurnRelays(await res.json())
      if (relays.length === 0) throw new Error('no metered turn credentials')
      return c.json({ iceServers: [...STUN_SERVERS, ...relays], turn: true })
    } catch (err) {
      console.error('beam metered turn error:', err)
    }
  }

  return c.json({ iceServers: STUN_SERVERS, turn: false })
})

// Clip Beam "nearby": receivers who opt in are listed to senders on the same public IP.
// IPv6 clients are grouped by /64 so one household is one group.
app.get('/api/beam/lobby/ws', async (c) => {
  if (!c.env.BEAM_LOBBY_DO) return c.json({ error: 'beam_unavailable' }, 503)
  if (c.req.header('Upgrade')?.toLowerCase() !== 'websocket') {
    return c.json({ error: 'expected_websocket' }, 426)
  }
  const role = c.req.query('role')
  if (role !== 'sender' && role !== 'receiver') return c.json({ error: 'invalid_role' }, 400)
  const ip = getClientIp(c.req.raw)
  const limit = await checkRateLimit(c.env.PASTE_KV, 'beam:lobby', ip)
  if (limit.limited) return c.json({ error: 'rate_limited', retryAfter: limit.retryAfter }, 429)
  const group = lobbyGroupForIp(ip)
  const name = (c.req.query('name') ?? '').slice(0, 100)
  return c.env.BEAM_LOBBY_DO.get(c.env.BEAM_LOBBY_DO.idFromName(`lobby:${group}`)).fetch(
    new Request(`https://beam-lobby/ws?role=${role}&name=${encodeURIComponent(name)}`, { headers: c.req.raw.headers }),
  )
})

// Large files (over 25 MB): the browser uploads straight to the bucket with signed links
app.post('/api/big/start',               handleBigStart)
app.post('/api/big/:slug/sign',          handleBigSign)
app.post('/api/big/:slug/complete',      handleBigComplete)
app.get('/api/big/:slug',                handleBigInfo)
app.get('/api/big/:slug/download',       handleBigDownload)
app.delete('/api/big/:slug',             handleBigDelete)

// Health check
app.get('/api/health', (c) => c.json({ ok: true }))

export default {
  fetch: app.fetch.bind(app),
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext) {
    const routerKey = env.NINEAI_ROUTER_KEY || env.ROUTER_KEY
    ctx.waitUntil(Promise.allSettled([
      sweepBigFiles(env, Date.now() + (Number(env.SWEEP_CLOCK_SKEW_MS) || 0)).then((r) => console.log('big sweep', JSON.stringify(r))),
      env.ANALYTICS_DO ? env.ANALYTICS_DO.get(env.ANALYTICS_DO.idFromName('global')).maintain() : Promise.resolve(),
      env.ROUTER_URL ? fetch(env.ROUTER_URL + '/models', { headers: routerKey ? { Authorization: 'Bearer ' + routerKey } : undefined, signal: AbortSignal.timeout(5000) }).catch(() => {}) : Promise.resolve()
    ]))
  },
}
