import type { Context } from 'hono'
import type { Env, Entry, FileItem } from '../lib/types'
import { getEntry, putEntry, putFileKV, deleteFileKV } from '../lib/kv'
import { verifyCode } from '../lib/crypto'
import { checkRateLimit, getClientIp } from '../lib/rateLimit'
import { validateMime } from '../lib/mime'
import { log } from '../lib/logger'
import { notifyRoom } from '../lib/notify'
import { normalizeNewlines } from '../lib/text'
import { collectFiles, stringField, textField } from '../lib/files'
import { BIG_MAX_BYTES, BIG_MAX_FILES, FILE_TTL_SECONDS } from '../lib/big'
import { claimUpload, releaseUpload, removeUploadFiles } from './big'
import { bundleFromRecord, bundleTotals, pruneExpiredBundles } from '../lib/bundles'

const MAX_TEXT_BYTES = 2 * 1024 * 1024
const MAX_FILE_BYTES = 25 * 1024 * 1024
const MAX_TOTAL_BYTES = 50 * 1024 * 1024

export async function handleUpdate(c: Context<{ Bindings: Env }>) {
  try {
    const slug = c.req.param('slug') ?? ''
    if (!slug) return c.json({ error: 'not_found' }, 404)
    const ip   = getClientIp(c.req.raw)

    // ── Rate limit ────────────────────────────────────────────────────────────
    // Check both global and per-slug rate limits
    const rlGlobal = await checkRateLimit(c.env.PASTE_KV, 'patch', ip)
    if (rlGlobal.limited) {
      await log('rate.limited', { endpoint: 'patch', ip, scope: 'global' }, c.env)
      return c.json({ error: 'rate_limited', retryAfter: rlGlobal.retryAfter }, 429, {
        'Retry-After': String(rlGlobal.retryAfter ?? 120)
      })
    }
    
    const rlSlug = await checkRateLimit(c.env.PASTE_KV, 'patch:slug', ip, slug)
    if (rlSlug.limited) {
      await log('rate.limited', { endpoint: 'patch', ip, slug, scope: 'per-slug' }, c.env)
      return c.json({ error: 'rate_limited', retryAfter: rlSlug.retryAfter }, 429, {
        'Retry-After': String(rlSlug.retryAfter ?? 120)
      })
    }

    // ── Load existing entry ───────────────────────────────────────────────────
    const entry = await getEntry(c.env.PASTE_KV, slug)
    if (!entry) return c.json({ error: 'not_found' }, 404)
    if (!entry.isPermanent && Date.now() > entry.expiresAt) return c.json({ error: 'expired' }, 404)

    // ── Parse form ───────────────────────────────────────────────────────────
    let form: FormData
    try {
      form = await c.req.formData()
    } catch {
      return c.json({ error: 'invalid_form' }, 400)
    }

    const editCode = stringField(form, 'editCode')

    // ── Verify edit code ──────────────────────────────────────────────────────
    if (!editCode) return c.json({ error: 'wrong_edit_code' }, 403)

    const pepper = c.env.APP_PEPPER
    if (!pepper) return c.json({ error: 'server_misconfigured' }, 500)
    const valid  = await verifyCode(
      editCode,
      entry.editCodeSalt,
      pepper,
      entry.editCodeHash,
    )

    if (!valid) {
      await log('auth.failed', { slug, ip }, c.env)
      return c.json({ error: 'wrong_edit_code' }, 403)
    }

    // ── Work out the result first ──────────────────────────────────────────────
    // Everything that can refuse the edit comes before anything is deleted, so a refused edit changes nothing.
    const updated: Entry = { ...entry, updatedAt: Date.now() }
    const nowMs = Date.now()
    const removeAll = stringField(form, 'removeFile') === 'true'

    // 1. Text content
    if (form.has('content')) {
      const content = normalizeNewlines(await textField(form, 'content'))
      if (content !== null) {
        if (new TextEncoder().encode(content).length > MAX_TEXT_BYTES) return c.json({ error: 'text_too_large' }, 400)
        updated.content = content
      }
    }

    // 2. Which of the clip's own files stay
    const rawKeep = form.getAll('keepFileIds') as string[]
    const filesExpired = !!entry.fileExpiresAt && entry.fileExpiresAt <= nowMs
    let retainedFiles: FileItem[] = []
    if (entry.hasFile && !removeAll && !filesExpired) {
      if (entry.files && entry.files.length > 0) {
        retainedFiles = rawKeep.length > 0 ? entry.files.filter((f) => rawKeep.includes(f.id)) : [...entry.files]
      } else if (entry.fileName && entry.fileSize && entry.fileMime) {
        retainedFiles.push({ id: 'f_1', fileName: entry.fileName, fileMime: entry.fileMime, fileSize: entry.fileSize })
      }
    }
    const droppedFiles = (entry.files ?? []).filter((f) => !retainedFiles.some((k) => k.id === f.id))

    // 3. New files kept with the clip
    const fileList = collectFiles(form)
    let newFilesSize = 0
    for (const f of fileList) {
      if (f.size > MAX_FILE_BYTES) return c.json({ error: 'file_too_large' }, 400)
      if (!(await validateMime(f))) return c.json({ error: 'mime_mismatch' }, 400)
      newFilesSize += f.size
    }
    if (fileList.length > 0 && retainedFiles.reduce((acc, f) => acc + f.fileSize, 0) + newFilesSize > MAX_TOTAL_BYTES) {
      return c.json({ error: 'file_too_large' }, 400)
    }

    // 4. Files in the file bucket: drop expired ones, remove some or all, or add a new upload
    const releaseIds = pruneExpiredBundles(updated)
    const trims: { id: string; ns: number[] }[] = []
    if (removeAll && updated.bundles?.length) {
      releaseIds.push(...updated.bundles.map((b) => b.id))
      updated.bundles = undefined
    }
    const removeRaw = stringField(form, 'removeBundleFiles')
    if (removeRaw && updated.bundles?.length) {
      let wanted: { id?: unknown; n?: unknown }[] = []
      try { wanted = JSON.parse(removeRaw) } catch { return c.json({ error: 'invalid_request' }, 400) }
      if (!Array.isArray(wanted)) return c.json({ error: 'invalid_request' }, 400)
      const next = []
      for (const b of updated.bundles) {
        const ns = wanted.filter((w) => w?.id === b.id && typeof w.n === 'number').map((w) => w.n as number)
        if (ns.length === 0) { next.push(b); continue }
        const files = b.files.filter((f) => !ns.includes(f.n))
        if (files.length === 0) releaseIds.push(b.id)
        else {
          trims.push({ id: b.id, ns })
          next.push({ ...b, files })
        }
      }
      updated.bundles = next.length ? next : undefined
    }
    const newBundleId = (stringField(form, 'bundleId') ?? '').trim()
    if (newBundleId) {
      if (fileList.length > 0) return c.json({ error: 'invalid_request' }, 400)
      // Attaching the same upload again would list its files twice and push back their deletion
      if (entry.bundles?.some((b) => b.id === newBundleId)) return c.json({ error: 'bundle_taken' }, 400)
      const until = Math.min(updated.isPermanent ? Number.MAX_SAFE_INTEGER : updated.expiresAt, nowMs + FILE_TTL_SECONDS * 1000)
      const claimed = await claimUpload(c.env, newBundleId, stringField(form, 'bundleToken'), slug, until)
      if ('error' in claimed) return c.json({ error: claimed.error }, claimed.error === 'bundle_forbidden' ? 403 : 400)
      const bundles = [...(updated.bundles ?? []), bundleFromRecord(claimed, until)]
      const totals = bundleTotals(bundles)
      if (totals.files > BIG_MAX_FILES || totals.bytes > BIG_MAX_BYTES || bundles.length > 10) {
        await releaseUpload(c.env, claimed.slug)
        return c.json({ error: 'too_large' }, 400)
      }
      updated.bundles = bundles
    }

    // ── Nothing can refuse the edit any more: store and delete ─────────────────
    for (const t of trims) await removeUploadFiles(c.env, t.id, t.ns)
    for (const id of releaseIds) await releaseUpload(c.env, id)

    const sharedFileExpiresAt = Math.min(
      updated.expiresAt,
      retainedFiles.length > 0 && entry.fileExpiresAt ? entry.fileExpiresAt : nowMs + (FILE_TTL_SECONDS * 1000),
    )

    for (const f of droppedFiles) await deleteFileKV(c.env.PASTE_KV, slug, f.id)
    // file:<slug> is a copy of the first file: it must not outlive that file
    const first = entry.files?.[0]
    const firstKept = first ? retainedFiles.some((f) => f.id === first.id) : retainedFiles.length > 0
    if (entry.hasFile && !firstKept) await deleteFileKV(c.env.PASTE_KV, slug)

    const newlyProcessedFiles: FileItem[] = []
    const fileTtl = Math.max(60, Math.ceil((sharedFileExpiresAt - nowMs) / 1000))
    for (let i = 0; i < fileList.length; i++) {
      const f = fileList[i]
      const fileId = `f_${retainedFiles.length + i + 1}_${nowMs}`
      await putFileKV(c.env.PASTE_KV, slug, await f.arrayBuffer(), fileTtl, fileId)
      newlyProcessedFiles.push({
        id: fileId,
        fileName: f.name,
        fileMime: f.type || 'application/octet-stream',
        fileSize: f.size,
      })
    }

    const combinedFiles = [...retainedFiles, ...newlyProcessedFiles]

    if (combinedFiles.length > 0) {
      updated.hasFile   = true
      updated.fileName  = combinedFiles[0].fileName
      updated.fileMime  = combinedFiles[0].fileMime
      updated.fileSize  = combinedFiles.reduce((acc, f) => acc + f.fileSize, 0)
      updated.files     = combinedFiles
      updated.fileExpiresAt = sharedFileExpiresAt
    } else {
      updated.hasFile  = false
      updated.fileName = undefined
      updated.fileMime = undefined
      updated.fileSize = undefined
      updated.files    = undefined
      updated.fileExpiresAt = undefined
    }

    // 4. Update entry type dynamically
    updated.type = updated.hasFile || updated.bundles?.length ? 'file' : 'text'


    await putEntry(c.env.PASTE_KV, updated)

    c.executionCtx?.waitUntil(notifyRoom(c.env, slug, updated.updatedAt))
    await log('entry.updated', { slug }, c.env)
    return c.json({ slug })
  } catch (err: unknown) {
    console.error('handleUpdate error:', err)
    return c.json({ error: 'internal_error', details: String(err instanceof Error ? err.message : err) }, 500)
  }
}

