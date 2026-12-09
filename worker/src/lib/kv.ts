import type { Entry, PublicEntry } from './types'

const ENTRY_PREFIX = 'entry:'
const FILE_PREFIX  = 'file:'
const DEFAULT_TTL_SECONDS = 21_600 // 6 hours

// ─── Helpers ──────────────────────────────────────────────────────────────────

function key(slug: string): string {
  return `${ENTRY_PREFIX}${slug}`
}

function fileKey(slug: string): string {
  return `${FILE_PREFIX}${slug}`
}

// ─── Read ─────────────────────────────────────────────────────────────────────

export async function getEntry(
  kv: KVNamespace,
  slug: string,
): Promise<Entry | null> {
  return kv.get<Entry>(key(slug), 'json')
}

// Strip sensitive fields before returning to client
export function toPublic(entry: Entry): PublicEntry {
  const pub = { ...entry }
  delete (pub as Partial<Entry>).editCodeHash
  delete (pub as Partial<Entry>).editCodeSalt
  return pub
}

// Compact metadata for KV list (must be under Cloudflare 1,024 bytes limit)
export function toPublicMetadata(entry: Entry): PublicEntry {
  const { content, files, bundles, ...pub } = toPublic(entry)
  return {
    ...pub,
    bundles: bundles ? bundles.map(b => ({ id: b.id, expiresAt: b.expiresAt, files: [] })) : undefined,
    content: content ? content.slice(0, 80) : undefined,
    files: files ? files.map(f => ({ id: f.id, fileName: f.fileName, fileMime: f.fileMime, fileSize: f.fileSize })).slice(0, 3) : undefined,
  }
}

// ─── Write ────────────────────────────────────────────────────────────────────

export async function putEntry(
  kv: KVNamespace,
  entry: Entry,
): Promise<void> {
  const ttl = Math.floor((entry.expiresAt - Date.now()) / 1000)
  const isPermanent = ttl > 2_838_240_000 // approx 90 years in seconds
  entry.isPermanent = isPermanent  // Set flag on entry
  const metadata: PublicEntry = toPublicMetadata(entry)
  
  if (isPermanent) {
    await kv.put(key(entry.slug), JSON.stringify(entry), {
      metadata,
    })
  } else {
    const safeTtl = Math.max(60, ttl)
    await kv.put(key(entry.slug), JSON.stringify(entry), {
      expirationTtl: safeTtl,
      metadata,
    })
  }
}




// ─── Delete ───────────────────────────────────────────────────────────────────

export async function deleteEntry(
  kv: KVNamespace,
  slug: string,
  entry?: Entry | null,
): Promise<void> {
  const activeEntry = entry !== undefined ? entry : await getEntry(kv, slug)
  
  await kv.delete(key(slug))
  await kv.delete(fileKey(slug))
  await kv.delete(`views:${slug}`)
  
  if (activeEntry && activeEntry.files) {
    for (const f of activeEntry.files) {
      await kv.delete(`file:${slug}:${f.id}`)
    }
  }
}

// ─── Separate View Counter (Avoids overwriting Entry on reads) ───────────────

export async function getViews(kv: KVNamespace, slug: string): Promise<number | null> {
  try {
    const val = await kv.get(`views:${slug}`)
    return val !== null ? parseInt(val, 10) : null
  } catch {
    return null
  }
}

export async function incrementViewsKV(
  kv: KVNamespace,
  slug: string,
  baseViews = 0,
): Promise<void> {
  try {
    const vKey = `views:${slug}`
    const val = await kv.get(vKey)
    const current = val !== null ? parseInt(val, 10) : baseViews
    await kv.put(vKey, String(current + 1), {
      expirationTtl: 2_592_000, // 30 days
    })
  } catch {
    // Non-critical background task; ignore failure
  }
}

// ─── Existence check ──────────────────────────────────────────────────────────

export async function entryExists(
  kv: KVNamespace,
  slug: string,
): Promise<boolean> {
  const meta = await kv.getWithMetadata(key(slug))
  return meta.value !== null
}

// ─── File Binary KV ───────────────────────────────────────────────────────────

export async function putFileKV(
  kv: KVNamespace,
  slug: string,
  data: ArrayBuffer,
  ttlSeconds?: number,
  fileId?: string,
): Promise<void> {
  const k = fileId ? `file:${slug}:${fileId}` : fileKey(slug)
  await kv.put(k, data, {
    expirationTtl: ttlSeconds || DEFAULT_TTL_SECONDS,
  })
}

export async function getFileKV(
  kv: KVNamespace,
  slug: string,
  fileId?: string,
): Promise<ArrayBuffer | null> {
  const k = fileId ? `file:${slug}:${fileId}` : fileKey(slug)
  return kv.get(k, 'arrayBuffer')
}

export async function deleteFileKV(
  kv: KVNamespace,
  slug: string,
  fileId?: string,
): Promise<void> {
  const k = fileId ? `file:${slug}:${fileId}` : fileKey(slug)
  await kv.delete(k)
}

