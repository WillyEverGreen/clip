import type { Context } from 'hono'
import { pruneExpiredBundles } from '../lib/bundles'
import { releaseUpload } from './big'
import type { Entry, Env } from '../lib/types'
import { bytesResponse, contentDisposition, safeMime } from '../lib/files'
import { getEntry, putEntry, toPublic, getFileKV, deleteFileKV, getViews, incrementViewsKV } from '../lib/kv'
import { isEncrypted, decryptContent, isEncryptedFileBuffer, decryptFileArrayBuffer } from '../lib/crypto'
import { notifyRoom } from '../lib/notify'

// ── ETag helpers ──────────────────────────────────────────────────────────────

/**
 * Generates a stable ETag for an entry based on slug + last mutation time + file size.
 * Cheap to compute (no hashing) and safe for public cache validation.
 */
function makeETag(slug: string, updatedAt: number, extra?: number): string {
  return `"${slug}-${updatedAt}-${extra ?? 0}"`
}

/**
 * Returns true if the client already has a fresh copy (matching ETag).
 * Allows the handler to short-circuit with 304 Not Modified.
 */
function isNotModified(req: Request, etag: string): boolean {
  const ifNoneMatch = req.headers.get('If-None-Match')
  return ifNoneMatch === etag || ifNoneMatch === '*'
}

// ── Self-heal ─────────────────────────────────────────────────────────────────

/**
 * Drops files whose time is up from `entry` (KV files and file-bucket uploads). The stored entry, the
 * leftover bytes and other viewers are brought up to date in the background.
 */
function selfHeal(c: Context<{ Bindings: Env }>, slug: string, entry: Entry): void {
  const expiredBundles = pruneExpiredBundles(entry)
  const filesExpired = !!entry.hasFile && !!entry.fileExpiresAt && Date.now() > entry.fileExpiresAt
  if (!expiredBundles.length && !filesExpired) return

  const goneIds = filesExpired ? (entry.files ?? []).map((f) => f.id) : []
  if (filesExpired) {
    entry.hasFile = false
    entry.fileName = undefined
    entry.fileMime = undefined
    entry.fileSize = undefined
    entry.files = undefined
    entry.fileExpiresAt = undefined
  }
  // What is left of a text-and-files clip is a text clip
  if (entry.content && !entry.hasFile && !entry.bundles?.length) entry.type = 'text'
  entry.updatedAt = Date.now()
  const updatedAt = entry.updatedAt

  c.executionCtx?.waitUntil((async () => {
    for (const id of expiredBundles) await releaseUpload(c.env, id)
    if (filesExpired) {
      await deleteFileKV(c.env.PASTE_KV, slug)
      for (const id of goneIds) await deleteFileKV(c.env.PASTE_KV, slug, id)
    }
    await putEntry(c.env.PASTE_KV, entry)
    await notifyRoom(c.env, slug, updatedAt)
  })())
}

// ── GET /api/entry/:slug/file ─────────────────────────────────────────────────

export async function handleReadFile(c: Context<{ Bindings: Env }>) {
  const slug   = c.req.param('slug') ?? ''
  const wantedId = c.req.query('fileId') || c.req.query('id')
  if (!slug) return c.json({ error: 'not_found' }, 404)
  const entry = await getEntry(c.env.PASTE_KV, slug)

  if (!entry) return c.json({ error: 'not_found' }, 404)
  if (!entry.isPermanent && Date.now() > entry.expiresAt) return c.json({ error: 'expired' }, 404)
  // Files kept in the file bucket: hand over to its download link (first file, or ?bundle=<id>&n=<n>)
  const liveBundles = (entry.bundles ?? []).filter((b) => b.expiresAt > Date.now() && b.files.length)
  if (!entry.hasFile || c.req.query('bundle')) {
    const wantId = c.req.query('bundle')
    const bundle = wantId ? liveBundles.find((b) => b.id === wantId) : liveBundles[0]
    if (!bundle) return c.json({ error: entry.bundles?.length ? 'expired' : 'not_found' }, 404)
    const n = Number(c.req.query('n') ?? bundle.files[0]!.n)
    if (!bundle.files.some((f) => f.n === n)) return c.json({ error: 'not_found' }, 404)
    return c.redirect(`${new URL(c.req.url).origin}/api/big/${bundle.id}/download?n=${n}`, 302)
  }
  if (entry.fileExpiresAt && Date.now() > entry.fileExpiresAt) return c.json({ error: 'expired' }, 404)

  let fileName = entry.fileName ?? 'download'
  let fileMime = entry.fileMime ?? 'application/octet-stream'
  let fileSize = entry.fileSize ?? 0

  // Without an id this is the clip's first file. Only clips from before several files were possible have no list.
  const item = entry.files?.length ? (wantedId ? entry.files.find(f => f.id === wantedId) : entry.files[0]) : undefined
  if (entry.files?.length && !item) return c.json({ error: 'not_found' }, 404)
  if (item) {
    fileName = item.fileName
    fileMime = item.fileMime
    fileSize = item.fileSize
  }

  // ── ETag / 304 for file downloads ─────────────────────────────────────────
  const etag = makeETag(slug, entry.updatedAt ?? entry.createdAt, fileSize)
  if (isNotModified(c.req.raw, etag)) {
    return new Response(null, {
      status: 304,
      headers: { 'ETag': etag, 'Cache-Control': 'no-cache, must-revalidate', 'Pragma': 'no-cache' },
    })
  }

  // The first file of an old clip may exist only under the clip's own key
  const fileData = await getFileKV(c.env.PASTE_KV, slug, item?.id)
    ?? (item && item === entry.files?.[0] ? await getFileKV(c.env.PASTE_KV, slug) : null)
  if (!fileData) return c.json({ error: 'not_found' }, 404)

  let serveData = fileData
  if (isEncryptedFileBuffer(fileData)) {
    const password = c.req.header('x-password') || c.req.header('x-pass') || c.req.query('password') || c.req.query('pass') || c.req.query('p')
    if (password) {
      const dec = await decryptFileArrayBuffer(fileData, password)
      if (dec) {
        serveData = dec.buffer
        fileName = dec.fileName
        fileMime = dec.fileMime
      } else {
        return c.text(`Error: Incorrect password for encrypted file in /${slug}.\n`, 401)
      }
    }
  }

  return bytesResponse(c.req.raw, serveData, {
    'Content-Type':        safeMime(fileMime),
    'Content-Disposition': contentDisposition('attachment', fileName),
    'ETag':                etag,
    'Cache-Control':       'no-cache, must-revalidate',
    'Pragma':              'no-cache',
  })
}

// ── GET /raw/:slug ────────────────────────────────────────────────────────────

export async function handleReadRaw(c: Context<{ Bindings: Env }>) {
  const slug = c.req.param('slug') ?? ''
  if (!slug) return c.text('Not found', 404)

  const entry = await getEntry(c.env.PASTE_KV, slug)
  if (!entry) return c.text('Not found', 404)
  if (!entry.isPermanent && Date.now() > entry.expiresAt) return c.text('Expired', 404)

  selfHeal(c, slug, entry)

  // ── ETag / 304 for raw text ────────────────────────────────────────────────
  const etag = makeETag(slug, entry.updatedAt ?? entry.createdAt)
  if (isNotModified(c.req.raw, etag)) {
    // Still increment separate view count in background even on 304
    c.executionCtx?.waitUntil(incrementViewsKV(c.env.PASTE_KV, slug, entry.views ?? 0))
    return new Response(null, {
      status: 304,
      headers: {
        'ETag': etag,
        'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
        'Pragma': 'no-cache',
      },
    })
  }

  // ── Increment view count non-blocking without overwriting entry document ──
  c.executionCtx?.waitUntil(incrementViewsKV(c.env.PASTE_KV, slug, entry.views ?? 0))

  // A clip with text prints its text, whatever is attached to it; a files-only clip hands over its first file
  if (!entry.content && (entry.type === 'file' || entry.hasFile || entry.bundles?.length)) return handleReadFile(c)

  const textContent = entry.content ?? ''

  // If content is encrypted, check if password was provided in query or header
  if (textContent && isEncrypted(textContent)) {
    const password = c.req.header('x-password') || c.req.header('x-pass') || c.req.query('password') || c.req.query('pass') || c.req.query('p')
    if (password) {
      const decrypted = await decryptContent(textContent, password)
      if (decrypted !== null) {
        if (decrypted === '{"file_lock":true}' || (entry.hasFile && decrypted === '')) {
          return handleReadFile(c)
        }
        return new Response(decrypted, {
          headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
            'Pragma': 'no-cache',
          },
        })
      }
      return c.text(`Error: Incorrect password for encrypted paste /${slug}.\nUsage: curl -sL "https://clip.foo.ng/r/${slug}?pass=<password>"\n`, 401)
    }
  }

  return new Response(textContent, {
    headers: {
      'Content-Type':  'text/plain; charset=utf-8',
      'ETag':          etag,
      'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
      'Pragma':        'no-cache',
    },
  })
}

// ── GET /api/entry/:slug ──────────────────────────────────────────────────────

export async function handleRead(c: Context<{ Bindings: Env }>) {
  const slug  = c.req.param('slug') ?? ''
  if (!slug) return c.json({ error: 'not_found' }, 404)
  const [entry, extraViews] = await Promise.all([
    getEntry(c.env.PASTE_KV, slug),
    getViews(c.env.PASTE_KV, slug),
  ])
  if (!entry) return c.json({ error: 'not_found' }, 404)
  if (!entry.isPermanent && Date.now() > entry.expiresAt) return c.json({ error: 'expired' }, 404)

  selfHeal(c, slug, entry)

  const userAgent = c.req.header('user-agent')?.toLowerCase() || ''
  const accept = c.req.header('accept')?.toLowerCase() || ''
  const isCli = userAgent.includes('curl') || userAgent.includes('wget')

  if (isCli && !accept.includes('application/json')) {
    return handleReadRaw(c)
  }

  const isPolling = c.req.query('poll') === 'true'
  const currentViews = extraViews !== null ? Math.max(entry.views ?? 0, extraViews) : (entry.views ?? 0)

  // ── ETag / 304 for JSON API ────────────────────────────────────────────────
  // Only return 304 for background polling where client only checks for content changes.
  // Real view requests (!isPolling) must return 200 with the freshly updated pub.views payload.
  const etag = makeETag(slug, entry.updatedAt ?? entry.createdAt)
  if (isPolling && isNotModified(c.req.raw, etag)) {
    return new Response(null, {
      status: 304,
      headers: {
        'ETag': etag,
        'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
        'Pragma': 'no-cache',
      },
    })
  }

  // ── Increment view count non-blocking without overwriting entry document ──
  if (!isPolling) {
    c.executionCtx?.waitUntil(incrementViewsKV(c.env.PASTE_KV, slug, currentViews))
  }

  const pub = toPublic(entry)
  pub.views = currentViews + (isPolling ? 0 : 1)

  return c.json(pub, 200, {
    'ETag':          etag,
    'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
    'Pragma':        'no-cache',
  })
}
