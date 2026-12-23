/**
 * Small rules shared by every route that accepts, serves or zips files.
 */
import { zipSync } from 'fflate'

/**
 * Text form field. `curl -F "content=@notes.txt"` sends the text as a file part, so read those too.
 * Returns null when the field is missing.
 */
export async function textField(form: FormData, name: string): Promise<string | null> {
  const value = form.get(name) as unknown
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return value
  return (value as File).text()
}

/** A plain string field; anything else (a file part, a missing field) is null. */
export function stringField(form: FormData, name: string): string | null {
  const value = form.get(name) as unknown
  return typeof value === 'string' ? value : null
}

/**
 * The uploaded files. Older pages send every file twice, as `files` and again as `file`, so a `file` part
 * is skipped when the same name and size was already sent as `files`. Two different files that merely share a name
 * and size inside one field (index.js from two folders) are both kept.
 */
export function collectFiles(form: FormData): File[] {
  // A form's empty file picker submits a nameless zero-byte file; a real empty file has a name
  const real = (items: unknown[]) => items.filter((item): item is File =>
    !!item && typeof item === 'object' && typeof (item as File).arrayBuffer === 'function' && ((item as File).size > 0 || !!(item as File).name))
  const main = real(form.getAll('files') as unknown[])
  const extra = real(form.getAll('file') as unknown[])
  return [...main, ...extra.filter((f) => !main.some((m) => m.name === f.name && m.size === f.size))]
}

/** Only files uploaded into a Live Pad belong to it. A pad opened from a clip merely points at the clip's own files. */
export function isLiveFileId(id: unknown): id is string {
  return typeof id === 'string' && /^live_\d+_[A-Za-z0-9]+$/.test(id)
}

/** A Content-Type that is safe to put in a header. */
export function safeMime(mime: string | undefined | null): string {
  const m = (mime ?? '').trim()
  return /^[\w.+-]+\/[\w.+-]+(\s*;\s*[\w-]+=[\w."-]+)*$/.test(m) && m.length <= 200 ? m : 'application/octet-stream'
}

/** Types a browser would run as a page. They are only ever handed out as downloads. */
export function isActiveContent(mime: string): boolean {
  return /html|xml|svg|javascript|ecmascript/i.test(mime)
}

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g

/** The real name for browsers (any language) plus a plain-ASCII one for tools such as `curl -OJ`. */
export function contentDisposition(kind: 'inline' | 'attachment', rawName: string): string {
  const name = zipEntryName(rawName.replace(LONE_SURROGATE, ''), 'download').slice(0, 200).replace(LONE_SURROGATE, '')
  const ascii = name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 128)
  const encoded = encodeURIComponent(name).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encoded}`
}

/** File bytes with single-range support: Safari refuses to play video without it, and other browsers cannot seek. */
export function bytesResponse(req: Request, data: ArrayBuffer, headers: Record<string, string>): Response {
  const size = data.byteLength
  const base = { ...headers, 'Accept-Ranges': 'bytes' }
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get('Range') ?? '')
  if (m && (m[1] !== '' || m[2] !== '')) {
    const start = m[1] === '' ? Math.max(0, size - Number(m[2])) : Number(m[1])
    const end = m[1] === '' || m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1)
    if (start > end || start >= size) {
      return new Response(null, { status: 416, headers: { ...base, 'Content-Range': `bytes */${size}` } })
    }
    return new Response(data.slice(start, end + 1), {
      status: 206,
      headers: { ...base, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': String(end - start + 1) },
    })
  }
  return new Response(data, { headers: { ...base, 'Content-Length': String(size) } })
}

/** Keeps letters of every language; removes paths, control characters and what Windows cannot store. */
export function zipEntryName(name: string, fallback: string): string {
  const clean = (raw: string) => {
    const base = raw.split(/[/\\]/).pop() ?? ''
    // eslint-disable-next-line no-control-regex
    return base.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_').trim().replace(/^\.+$/, '')
  }
  return clean(name) || clean(fallback) || 'file'
}

/** Collects files for a zip, giving repeats readable names: "a.txt", "a (2).txt", ... */
export class ZipBuilder {
  // No prototype, so a file called "constructor" is an ordinary name
  private readonly entries: Record<string, Uint8Array> = Object.create(null) as Record<string, Uint8Array>
  private count = 0

  add(rawName: string, data: Uint8Array, fallback = 'file'): void {
    // fflate keeps names in ordinary objects, where "__proto__" is not a usable key
    const name = zipEntryName(rawName, fallback).replace(/^__proto__$/, '_proto_')
    const dot = name.lastIndexOf('.')
    const base = dot > 0 ? name.slice(0, dot) : name
    const ext = dot > 0 ? name.slice(dot) : ''
    let unique = name
    for (let n = 2; unique in this.entries; n++) unique = `${base} (${n})${ext}`
    this.entries[unique] = data
    this.count++
  }

  get size(): number {
    return this.count
  }

  build(): Uint8Array {
    return zipSync(this.entries)
  }
}
