/**
 * Work on a Live Pad's files that needs their contents. In a locked pad they are encrypted with the room password,
 * so it all happens here in the browser.
 */
import { zipSync, strToU8 } from 'fflate'
import { batchDeleteLiveFiles, fetchLiveFile, uploadLiveFile, type ApiError, type FileItem } from './api'
import { decryptFileBuffer, encryptFile, isEncryptedFileBuffer } from './crypto'

export class LiveFileError extends Error {}

type GetBlob = (id: string) => Blob | undefined

/** Every file, decrypted. Throws, naming the file, if one cannot be read: callers go on to replace or save them. */
export async function readLiveFiles(slug: string, files: FileItem[], password: string, getBlob?: GetBlob): Promise<File[]> {
  const out: File[] = []
  for (const f of files) {
    const local = getBlob?.(f.id)
    const buf = local ? await local.arrayBuffer() : await fetchLiveFile(slug, f, password)
      .then((res) => (res.ok ? res.arrayBuffer() : null))
      .catch(() => null)
    if (!buf) throw new LiveFileError(`Could not read "${f.fileName}" from this pad. Try again, or remove that file first.`)
    if (!isEncryptedFileBuffer(buf)) {
      out.push(new File([buf], f.fileName, { type: f.fileMime }))
      continue
    }
    const dec = password ? await decryptFileBuffer(buf, password) : null
    if (!dec) throw new LiveFileError(`"${f.fileName}" is locked with a different password. Remove it first.`)
    out.push(new File([dec.blob], dec.fileName, { type: dec.fileMime }))
  }
  return out
}

/**
 * Replaces files with copies stored under the room's new password (or none). Each copy is up before its original
 * goes, unless the room is too full to hold both.
 */
export async function replaceLiveFiles(slug: string, originals: FileItem[], plain: File[], password: string): Promise<void> {
  const failed: string[] = []
  for (let i = 0; i < originals.length; i++) {
    const old = originals[i]!
    const copy = password ? await encryptFile(plain[i]!, password) : plain[i]!
    const send = () => uploadLiveFile(slug, copy, undefined, password)
    try {
      try {
        await send()
      } catch (err) {
        if ((err as ApiError)?.error !== 'room_storage_limit_exceeded') throw err
        await batchDeleteLiveFiles(slug, [old.id], password)
        await send()
      }
      await batchDeleteLiveFiles(slug, [old.id], password).catch(() => undefined)
    } catch {
      failed.push(old.fileName)
    }
  }
  if (failed.length) throw new LiveFileError(`The password was changed, but these files could not be moved to it: ${failed.join(', ')}. Please add them again.`)
}

/** The pad's text and files as one zip, readable without the password. */
export async function zipLivePad(slug: string, text: string, files: FileItem[], password: string, getBlob?: GetBlob): Promise<Blob> {
  const entries = new Map<string, Uint8Array>()
  if (text) entries.set(`${slug}.txt`, strToU8(text))
  for (const file of await readLiveFiles(slug, files, password, getBlob)) {
    const name = (file.name.split(/[/\\]/).pop() || 'file').replace(/^\.+$/, 'file').replace(/^__proto__$/, '_proto_')
    const dot = name.lastIndexOf('.')
    let unique = name
    for (let n = 2; entries.has(unique); n++) unique = dot > 0 ? `${name.slice(0, dot)} (${n})${name.slice(dot)}` : `${name} (${n})`
    entries.set(unique, new Uint8Array(await file.arrayBuffer()))
  }
  return new Blob([zipSync(Object.fromEntries(entries), { level: 1 }) as BlobPart], { type: 'application/zip' })
}
