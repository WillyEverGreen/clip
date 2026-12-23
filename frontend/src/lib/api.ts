import { computeAuthHash } from './crypto'

const LIVE_WORKER_URL = 'https://clip-worker.saibalkawade10.workers.dev'
const isLocal = typeof window !== 'undefined' && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
export const BASE = (typeof import.meta !== 'undefined' && (import.meta as ImportMeta & { env?: { VITE_API_URL?: string } }).env?.VITE_API_URL) || (isLocal ? '' : LIVE_WORKER_URL)

// Public-facing origin used for CLI commands shown to users.
// Uses the browser's current domain (clip.foo.ng in prod, localhost in dev)
// so commands always show the clean public URL, not the internal worker URL.
const PUBLIC_ORIGIN = typeof window !== 'undefined' ? window.location.origin : 'https://clip.foo.ng'

export interface FileItem {
  id: string
  fileName: string
  fileMime: string
  fileSize: number
}

export interface PublicEntry {
  slug: string
  type: 'text' | 'file'
  content?: string
  fileName?: string
  fileMime?: string
  fileSize?: number
  hasFile?: boolean
  files?: FileItem[]
  /** Files kept in the file bucket (too big for KV), grouped by upload */
  bundles?: { id: string; expiresAt: number; files: { n: number; name: string; size: number; type: string }[] }[]
  createdAt: number
  updatedAt?: number
  expiresAt: number
  fileExpiresAt?: number
  views?: number
  isPermanent?: boolean
}

export interface CreateResponse { slug: string; expiresAt: number }
export interface ApiError       { error: string; retryAfter?: number }


// ── Create ────────────────────────────────────────────────────────────────────
export async function createEntry(data: FormData): Promise<CreateResponse> {
  const res = await fetch(`${BASE}/api/entry`, { method: 'POST', body: data })
  const json = await res.json()
  if (!res.ok) throw json as ApiError
  return json as CreateResponse
}

/**
 * Like createEntry but reports upload progress via onProgress(0..100).
 * Falls back to plain fetch if XHR is unavailable.
 */
export function createEntryWithProgress(
  data: FormData,
  onProgress: (pct: number) => void,
): Promise<CreateResponse> {
  return xhrUpload<CreateResponse>(`${BASE}/api/entry`, 'POST', data, onProgress)
}

/**
 * Like updateEntry but reports upload progress via onProgress(0..100).
 */
export function updateEntryWithProgress(
  slug: string,
  data: FormData,
  onProgress: (pct: number) => void,
): Promise<void> {
  return xhrUpload<void>(`${BASE}/api/entry/${slug}`, 'PATCH', data, onProgress)
}

/** Generic XHR wrapper with upload progress */
function xhrUpload<T>(url: string, method: string, data: FormData, onProgress: (pct: number) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open(method, url)

    xhr.upload.addEventListener('progress', (e) => {
      if (e.lengthComputable) {
        onProgress(Math.round((e.loaded / e.total) * 100))
      }
    })

    xhr.addEventListener('load', () => {
      onProgress(100)
      let json: T | ApiError
      try { 
        json = JSON.parse(xhr.responseText) as T | ApiError
      } catch { 
        json = { error: 'parse_error' } as ApiError
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(json as T)
      } else {
        reject(json as ApiError)
      }
    })

    xhr.addEventListener('error', () => reject({ error: 'network_error' } as ApiError))
    xhr.addEventListener('timeout', () => reject({ error: 'timeout' } as ApiError))

    xhr.send(data)
  })
}

// ── Read ──────────────────────────────────────────────────────────────────────
export async function getEntry(slug: string, cacheBust?: string, isPoll?: boolean): Promise<PublicEntry | null> {
  let url = `${BASE}/api/entry/${slug}`
  const params = new URLSearchParams()
  if (cacheBust) params.append('_t', cacheBust)
  if (isPoll) params.append('poll', 'true')
  
  const queryString = params.toString()
  if (queryString) {
    url += `?${queryString}`
  }

  const res = await fetch(url, {
    // Bypass browser HTTP cache to always get the freshest data
    cache: 'no-store',
  })
  if (res.status === 404) return null
  // 304 Not Modified — no body to parse; caller should keep existing data
  if (res.status === 304) return null
  if (!res.ok) throw await res.json()
  return res.json()
}

// ── Public-facing CLI URL helpers (use the user's domain, not the internal worker URL) ───────
export function fileUrl(slug: string, fileId?: string): string {
  return fileId
    ? `${PUBLIC_ORIGIN}/f/${slug}?id=${encodeURIComponent(fileId)}`
    : `${PUBLIC_ORIGIN}/f/${slug}`
}

export function rawUrl(slug: string): string {
  return `${PUBLIC_ORIGIN}/r/${slug}`
}

export function zipUrl(slug: string): string {
  return `${PUBLIC_ORIGIN}/z/${slug}.zip`
}

// ── Live Pad API Helpers ───────────────────────────────────────────────────────
/**
 * Proof that this browser knows the room password. The password itself is never sent: it also encrypts the
 * room's files, so the server must not learn it.
 */
async function liveAuthHeaders(slug: string, password?: string): Promise<Record<string, string>> {
  const pass = password ?? (typeof window !== 'undefined' ? sessionStorage.getItem('clip_live_pass_' + slug) : null)
  if (!pass) return {}
  // The salt changes whenever the password is set, so ask for the current one
  const room = await getLiveState(slug)
  if (!room.isProtected || !room.salt) return {}
  return { 'x-auth-hash': await computeAuthHash(pass, room.salt) }
}

/** Direct link to a file in a public pad. A locked pad's files need `fetchLiveFile`. */
export function liveFileDownloadUrl(slug: string, fileId: string, mime?: string, name?: string): string {
  const q = new URLSearchParams()
  if (mime) q.set('mime', mime)
  if (name) q.set('name', name)
  const query = q.toString() ? `?${q.toString()}` : ''
  return `${BASE}/api/live/${slug}/file/${encodeURIComponent(fileId)}${query}`
}

export async function fetchLiveFile(slug: string, file: { id: string; fileName: string; fileMime: string }, password?: string): Promise<Response> {
  return fetch(liveFileDownloadUrl(slug, file.id, file.fileMime, file.fileName), { headers: await liveAuthHeaders(slug, password) })
}

export async function uploadLiveFile(
  slug: string,
  file: File,
  onProgress?: (pct: number) => void,
  /** Room password, when the caller has it but has not stored it for the session (room creation). */
  password?: string,
): Promise<FileItem> {
  const form = new FormData()
  form.append('file', file, file.name)
  const auth = await liveAuthHeaders(slug, password)

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', `${BASE}/api/live/${slug}/upload`)

    for (const [name, value] of Object.entries(auth)) xhr.setRequestHeader(name, value)

    xhr.upload.addEventListener('progress', (e) => {
      if (e.lengthComputable && onProgress) {
        onProgress(Math.round((e.loaded / e.total) * 100))
      }
    })

    xhr.addEventListener('load', () => {
      if (onProgress) onProgress(100)
      interface UploadResponse {
        ok: boolean
        file: FileItem
      }
      let json: UploadResponse | ApiError
      try { 
        json = JSON.parse(xhr.responseText) as UploadResponse | ApiError
      } catch { 
        json = { error: 'parse_error' } as ApiError
      }
      if (xhr.status >= 200 && xhr.status < 300 && 'file' in json) {
        resolve(json.file)
      } else {
        reject(json as ApiError)
      }
    })

    xhr.addEventListener('error', () => reject({ error: 'network_error' } as ApiError))
    xhr.addEventListener('timeout', () => reject({ error: 'timeout' } as ApiError))

    xhr.send(form)
  })
}

export interface LiveStateResponse {
  text: string
  files: FileItem[]
  peers: number
  isProtected?: boolean
  salt?: string
  error?: string
}

/** Zip of a public pad, built by the server. A locked pad is zipped in the browser (see livePadFiles.ts). */
export function liveZipDownloadUrl(slug: string): string {
  return `${BASE}/api/live/${slug}/zip`
}

export async function deleteLiveFile(slug: string, fileId: string): Promise<void> {
  const headers = await liveAuthHeaders(slug)

  const res = await fetch(`${BASE}/api/live/${slug}/file/${fileId}`, {
    method: 'DELETE',
    headers,
  })
  if (!res.ok) {
    const json = await res.json().catch(() => ({}))
    throw json
  }
}

export async function batchDeleteLiveFiles(slug: string, fileIds: string[], password?: string): Promise<void> {
  const headers = { 'Content-Type': 'application/json', ...await liveAuthHeaders(slug, password) }

  const res = await fetch(`${BASE}/api/live/${slug}/files/delete`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ fileIds }),
  })
  if (!res.ok) {
    const json = await res.json().catch(() => ({}))
    throw json
  }
}

export async function setLiveSecurity(
  slug: string,
  isProtected: boolean,
  authHash?: string,
  salt?: string,
  currentHash?: string,
  editCode?: string,
): Promise<{ ok: boolean; isProtected: boolean }> {
  const res = await fetch(`${BASE}/api/live/${slug}/security`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ isProtected, authHash, salt, currentHash, editCode }),
  })
  if (!res.ok) throw await res.json().catch(() => ({ error: 'security_failed' }))
  return res.json()
}

export async function seedLiveRoom(
  slug: string,
  text?: string,
  files?: FileItem[],
  /** Room password, when the caller has it but has not stored it for the session. */
  password?: string,
): Promise<void> {
  const headers = { 'Content-Type': 'application/json', ...await liveAuthHeaders(slug, password) }
  const res = await fetch(`${BASE}/api/live/${slug}/seed`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ text, files }),
  })
  if (!res.ok) throw await res.json().catch(() => ({ error: 'seed_failed' }))
}

export async function appendLiveText(slug: string, text: string, password?: string): Promise<void> {
  const headers = { 'Content-Type': 'application/json', ...await liveAuthHeaders(slug, password) }
  const res = await fetch(`${BASE}/api/live/${slug}/append`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ text }),
  })
  if (!res.ok) throw await res.json().catch(() => ({ error: 'append_failed' }))
}

export async function getLiveState(slug: string): Promise<LiveStateResponse> {
  const res = await fetch(`${BASE}/api/live/${slug}?_t=${Date.now()}`, {
    cache: 'no-store',
  })
  if (!res.ok) throw await res.json()
  return res.json()
}

/**
 * Requests a guaranteed-unique, production-grade slug from the worker.
 * The server checks KV paste collisions, RESERVED words, and previously issued
 * Live Pad slugs before atomically claiming the slug for 30 days.
 *
 * Falls back to a cryptographically-secure client-side slug (10 chars, base-36)
 * when the network is unavailable, so the UI never blocks.
 */
export async function getUniqueLiveSlug(): Promise<string> {
  try {
    const res = await fetch(`${BASE}/api/live/new-slug`, { cache: 'no-store' })
    if (res.ok) {
      const json = await res.json() as { slug?: string }
      if (json.slug && typeof json.slug === 'string') return json.slug
    }
  } catch {
    // Network unavailable — fall through to local fallback
  }
  // Cryptographically secure offline fallback (never Math.random)
  const bytes = crypto.getRandomValues(new Uint8Array(8))
  return Array.from(bytes).map(b => b.toString(36).padStart(2, '0')).join('').slice(0, 10)
}




// ── Verify edit code ──────────────────────────────────────────────────────────
export async function verifyEditCode(slug: string, editCode: string): Promise<boolean> {
  const res = await fetch(`${BASE}/api/entry/${slug}/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ editCode }),
  })
  const json = await res.json()
  // "Too many tries" is not "wrong code"
  if (!res.ok) throw json as ApiError
  return json.valid === true
}

// ── Update ────────────────────────────────────────────────────────────────────
export async function updateEntry(slug: string, data: FormData): Promise<void> {
  const res = await fetch(`${BASE}/api/entry/${slug}`, { method: 'PATCH', body: data })
  const json = await res.json()
  if (!res.ok) throw json as ApiError
}

// ── Delete ────────────────────────────────────────────────────────────────────
export async function deleteEntry(slug: string, editCode: string): Promise<void> {
  const res = await fetch(`${BASE}/api/entry/${slug}`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ editCode }),
  })
  if (!res.ok) throw await res.json()
}

// ── Admin ─────────────────────────────────────────────────────────────────────
export interface AdminStats {
  totalViews: number
  textCount: number
  fileCount: number
  totalBytes: number
  liveRoomsCount?: number
}

export interface AdminListResponse {
  total: number
  stats: AdminStats
  entries: PublicEntry[]
}

export interface LiveRoomInfo {
  slug: string
  createdAt: number
  updatedAt: number
  expiresAt: number
  isProtected: boolean
  fileCount: number
  totalFileSize?: number
  textLength: number
  textPreview?: string
  peers: number
}

export interface AdminLiveRoomsResponse {
  total: number
  stats: {
    totalActiveRooms: number
    totalPeers: number
    totalFiles: number
    protectedRooms: number
  }
  rooms: LiveRoomInfo[]
}

export async function fetchAdminEntries(adminKey: string): Promise<AdminListResponse> {
  const res = await fetch(`${BASE}/api/admin/entries`, {
    headers: { 'Authorization': `Bearer ${adminKey}` },
  })
  const json = await res.json()
  if (!res.ok) throw json as ApiError
  return json as AdminListResponse
}

export async function fetchAdminLiveRooms(adminKey: string): Promise<AdminLiveRoomsResponse> {
  const res = await fetch(`${BASE}/api/admin/live-rooms`, {
    headers: { 'Authorization': `Bearer ${adminKey}` },
  })
  const json = await res.json()
  if (!res.ok) throw json as ApiError
  return json as AdminLiveRoomsResponse
}

export async function adminDeleteEntry(slug: string, adminKey: string): Promise<void> {
  const res = await fetch(`${BASE}/api/admin/entry/${slug}`, {
    method: 'DELETE',
    headers: { 'Authorization': `Bearer ${adminKey}` },
  })
  const json = await res.json()
  if (!res.ok) throw json as ApiError
}

export async function adminDeleteLiveRoom(slug: string, adminKey: string): Promise<void> {
  const res = await fetch(`${BASE}/api/admin/live/${slug}`, {
    method: 'DELETE',
    headers: { 'Authorization': `Bearer ${adminKey}` },
  })
  const json = await res.json()
  if (!res.ok) throw json as ApiError
}

export async function adminPurgeAllEntries(adminKey: string): Promise<number> {
  const res = await fetch(`${BASE}/api/admin/purge`, {
    method: 'DELETE',
    headers: { 'Authorization': `Bearer ${adminKey}` },
  })
  const json = await res.json()
  if (!res.ok) throw json as ApiError
  return json.deletedCount || 0
}

// ── Admin Analytics & IP Exclusion ────────────────────────────────────────────

export interface AnalyticsSummary {
  range: 'today' | '7d' | '30d' | string
  totalViews: number
  uniqueVisitors: number
  topPaths: Array<{ path: string; count: number }>
  topReferrers: Array<{ referrer: string; count: number }>
  topCountries: Array<{ country: string; count: number }>
  devices: Array<{ device: string; count: number }>
  deviceBreakdown?: Record<string, number>
}

export async function fetchAdminAnalytics(
  adminKey: string,
  range: 'today' | '7d' | '30d' = 'today'
): Promise<AnalyticsSummary> {
  const res = await fetch(`${BASE}/api/admin/analytics?range=${range}`, {
    headers: { 'Authorization': `Bearer ${adminKey}` },
  })
  const json = await res.json()
  if (!res.ok) throw json as ApiError
  return json as AnalyticsSummary
}

export async function fetchAdminDetectedIp(adminKey: string): Promise<{ ip: string }> {
  const res = await fetch(`${BASE}/api/admin/analytics/detected-ip`, {
    headers: { 'Authorization': `Bearer ${adminKey}` },
  })
  const json = await res.json()
  if (!res.ok) throw json as ApiError
  return json as { ip: string }
}

export async function fetchAdminExcludedIps(adminKey: string): Promise<{ excludedIps: string[] }> {
  const res = await fetch(`${BASE}/api/admin/analytics/excluded-ips`, {
    headers: { 'Authorization': `Bearer ${adminKey}` },
  })
  const json = await res.json()
  if (!res.ok) throw json as ApiError
  return json as { excludedIps: string[] }
}

export async function addAdminExcludedIp(
  adminKey: string,
  ip: string
): Promise<{ success: boolean; excludedIps: string[] }> {
  const res = await fetch(`${BASE}/api/admin/analytics/excluded-ips`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${adminKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ action: 'add', ip }),
  })
  const json = await res.json()
  if (!res.ok) throw json as ApiError
  return json as { success: boolean; excludedIps: string[] }
}

export async function removeAdminExcludedIp(
  adminKey: string,
  ip: string
): Promise<{ success: boolean; excludedIps: string[] }> {
  const res = await fetch(`${BASE}/api/admin/analytics/excluded-ips`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${adminKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ action: 'remove', ip }),
  })
  const json = await res.json()
  if (!res.ok) throw json as ApiError
  return json as { success: boolean; excludedIps: string[] }
}

// ── Helpers ───────────────────────────────────────────────────────────────────
export function formatBytes(bytes: number): string {
  if (bytes < 1024)        return `${bytes} B`
  if (bytes < 1024 ** 2)   return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 ** 3)   return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`
}

export function getTimeZoneAbbr(date: Date = new Date()): string {
  try {
    const tz = typeof Intl !== 'undefined' ? Intl.DateTimeFormat().resolvedOptions().timeZone : ''
    if (tz === 'Asia/Kolkata' || tz === 'Asia/Calcutta') return 'IST'
    const offset = -date.getTimezoneOffset()
    if (offset === 330) return 'IST'

    const parts = new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' }).formatToParts(date)
    const tzPart = parts.find((p) => p.type === 'timeZoneName')
    if (tzPart && !tzPart.value.startsWith('GMT') && !tzPart.value.startsWith('UTC')) {
      return tzPart.value
    }

    const sign = offset >= 0 ? '+' : '-'
    const absOffset = Math.abs(offset)
    const tzHours = Math.floor(absOffset / 60)
    const tzMins = (absOffset % 60).toString().padStart(2, '0')
    return `GMT${sign}${tzHours}${tzMins !== '00' ? `:${tzMins}` : ''}`
  } catch {
    return 'IST'
  }
}

export function formatLocalDate(timestamp: number): string {
  if (!timestamp || isNaN(timestamp) || timestamp <= 0) return '—'
  const d = new Date(timestamp)
  if (isNaN(d.getTime())) return '—'
  const day = d.getDate().toString().padStart(2, '0')
  const month = d.toLocaleString('en-US', { month: 'short' })
  const year = d.getFullYear()
  const hours = d.getHours().toString().padStart(2, '0')
  const minutes = d.getMinutes().toString().padStart(2, '0')
  const tz = getTimeZoneAbbr(d)

  return `${day} ${month} ${year} ${hours}:${minutes} ${tz}`
}