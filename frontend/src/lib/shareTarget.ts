const SHARE_DB_NAME = 'clip-share-target'
const SHARE_STORE_NAME = 'incoming'
const SHARE_KEY = 'latest'
const SAVED_TARGET_KEY = 'clip_share_target'
const MAX_SHARE_AGE_MS = 10 * 60 * 1000

export interface PendingShare {
  files: File[]
  text: string
}

export interface SavedShareTarget {
  kind: 'clip' | 'live'
  slug: string
  editCode?: string
}

interface StoredShareRecord {
  createdAt?: number
  title?: string
  text?: string
  url?: string
  files?: unknown[]
}

function openShareDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(SHARE_DB_NAME, 1)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(SHARE_STORE_NAME)) {
        db.createObjectStore(SHARE_STORE_NAME)
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

export async function consumePendingShare(): Promise<PendingShare | null> {
  if (typeof indexedDB === 'undefined') return null
  let db: IDBDatabase | null = null
  try {
    db = await openShareDb()
    const database = db
    const record = await new Promise<StoredShareRecord | undefined>((resolve, reject) => {
      const tx = database.transaction(SHARE_STORE_NAME, 'readwrite')
      const store = tx.objectStore(SHARE_STORE_NAME)
      const getReq = store.get(SHARE_KEY)
      getReq.onsuccess = () => {
        store.delete(SHARE_KEY)
        resolve(getReq.result as StoredShareRecord | undefined)
      }
      getReq.onerror = () => reject(getReq.error)
    })
    if (!record) return null
    if (record.createdAt && Date.now() - record.createdAt > MAX_SHARE_AGE_MS) {
      return null
    }
    const files = Array.isArray(record.files)
      ? record.files.filter((f): f is File => f instanceof File && Boolean(f.name))
      : []
    const fileNames = new Set(
      files.flatMap((f) => {
        const lower = f.name.trim().toLowerCase()
        const stem = lower.replace(/\.[^.]+$/, '')
        return stem && stem !== lower ? [lower, stem] : [lower]
      }),
    )
    const cleanTitle = (files.length > 0 && record.title && fileNames.has(record.title.trim().toLowerCase()))
      ? ''
      : record.title
    const textParts = [cleanTitle, record.text, record.url]
      .map((s) => (typeof s === 'string' ? s.trim() : ''))
      .filter(Boolean)
    const uniqueParts = textParts.filter((part, idx) => textParts.indexOf(part) === idx)
    const text = uniqueParts.join('\n')
    if (files.length === 0 && !text) return null
    return { files, text }
  } catch {
    return null
  } finally {
    db?.close()
  }
}

export function getSavedShareTarget(): SavedShareTarget | null {
  try {
    const raw = localStorage.getItem(SAVED_TARGET_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<SavedShareTarget>
    const slug = typeof parsed.slug === 'string' ? parsed.slug.trim().toLowerCase() : ''
    if (!slug) return null
    const kind = parsed.kind === 'live' ? 'live' : 'clip'
    const editCode = typeof parsed.editCode === 'string' ? parsed.editCode : undefined
    return { kind, slug, editCode }
  } catch {
    return null
  }
}

export function saveShareTarget(target: SavedShareTarget): void {
  try {
    const slug = target.slug.trim().toLowerCase()
    if (!slug) return
    const clean: SavedShareTarget = {
      kind: target.kind,
      slug,
      ...(target.editCode ? { editCode: target.editCode } : {}),
    }
    localStorage.setItem(SAVED_TARGET_KEY, JSON.stringify(clean))
  } catch {
    // Ignore storage quota / private mode errors
  }
}

export function clearSavedShareTarget(): void {
  try {
    localStorage.removeItem(SAVED_TARGET_KEY)
  } catch {
    // Ignore
  }
}
