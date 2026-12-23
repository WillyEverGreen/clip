/**
 * Regression tests for the December 2026 audit that need nothing running. Every check imports the real module.
 * Run with: node scripts/test-audit.mjs   (also part of `npm test`)
 */
import { register, createRequire } from 'node:module'
import assert from 'node:assert/strict'
import fs from 'node:fs'

// Resolve extensionless TypeScript imports, and stand in for the Workers runtime module
register(`data:text/javascript,
export async function resolve(specifier, context, next) {
  if (specifier === 'cloudflare:workers') return { url: 'data:text/javascript,export class DurableObject{constructor(ctx,env){this.ctx=ctx;this.env=env;}}', shortCircuit: true };
  try { return await next(specifier, context) } catch (err) {
    if (specifier.startsWith('.')) for (const end of ['.ts', '/index.ts']) { try { return await next(specifier + end, context) } catch {} }
    throw err;
  }
}`)

const { unzipSync, strFromU8, strToU8 } = createRequire(new URL('../worker/package.json', import.meta.url))('fflate')
const files = await import('../worker/src/lib/files.ts')
const { validateMime } = await import('../worker/src/lib/mime.ts')
const { isAllowedOrigin } = await import('../worker/src/lib/cors.ts')
const { cleanFileName, attachmentDisposition } = await import('../worker/src/lib/big.ts')
const { sanitizePath } = await import('../worker/src/handlers/analytics.ts')
const { AnalyticsStore } = await import('../worker/src/durable/AnalyticsStore.ts')
const { ClipRoom } = await import('../worker/src/durable/ClipRoom.ts')
const { decryptContent: workerDecrypt } = await import('../worker/src/lib/crypto.ts')
const { encryptContent, decryptContent } = await import('../frontend/src/lib/crypto.ts')
const { normalizeMathAndText } = await import('../frontend/src/lib/mathText.ts')
const { default: app } = await import('../worker/src/index.ts')

let passed = 0
let failed = 0
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  \x1b[32m✓\x1b[0m ${name}`) }
  catch (err) { failed++; console.error(`  \x1b[31m✗\x1b[0m ${name}\n    ${err?.stack || err}`) }
}
const file = (body, name, type = 'text/plain') => new File([body], name, { type })

console.log('\n\x1b[1mAudit regressions (offline)\x1b[0m')

// ── Encryption ───────────────────────────────────────────────────────────────
await test('text of any size can be password-locked, and both sides can open it', async () => {
  for (const size of [0, 1, 0x7fff, 0x8000, 130_000, 1_500_000]) {
    const text = 'é'.repeat(size / 2) + 'x'.repeat(size % 2)
    const locked = await encryptContent(text, 'pässword')
    assert.equal(await decryptContent(locked, 'pässword'), text, `${size} in the browser`)
    assert.equal(await workerDecrypt(locked, 'pässword'), text, `${size} on the worker`)
  }
  assert.equal(await decryptContent(await encryptContent('x', 'right'), 'wrong'), null)
})

// ── Form parsing ─────────────────────────────────────────────────────────────
await test('uploads: two different files with one name and size are both kept, a file sent twice is not', () => {
  const form = new FormData()
  form.append('files', file('aaaa', 'index.js'))
  form.append('files', file('bbbb', 'index.js'))
  form.append('file', file('aaaa', 'index.js'))
  form.append('file', file('zz', 'other.js'))
  form.append('files', file('', '.gitkeep'))
  form.append('files', file('', ''))
  assert.deepEqual(files.collectFiles(form).map((f) => `${f.name}:${f.size}`), ['index.js:4', 'index.js:4', '.gitkeep:0', 'other.js:2'])
})

await test('text fields accept a file part, as sent by curl -F "content=@file"', async () => {
  const form = new FormData()
  form.append('content', file('from a file', 'notes.txt'))
  form.append('plain', 'typed')
  assert.equal(await files.textField(form, 'content'), 'from a file')
  assert.equal(await files.textField(form, 'plain'), 'typed')
  assert.equal(await files.textField(form, 'missing'), null)
  assert.equal(files.stringField(form, 'content'), null)
})

// ── File signatures ──────────────────────────────────────────────────────────
await test('MP4s from any encoder and empty or split zips pass; impostors do not', async () => {
  const mp4 = (len) => file(new Uint8Array([0, 0, 0, len, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]), 'v.mp4', 'video/mp4')
  for (const len of [0x14, 0x18, 0x1c, 0x20, 0x24]) assert.equal(await validateMime(mp4(len)), true, `box length ${len}`)
  assert.equal(await validateMime(file('not a video at all', 'v.mp4', 'video/mp4')), false)
  for (const tail of [[3, 4], [5, 6], [7, 8]]) assert.equal(await validateMime(file(new Uint8Array([0x50, 0x4b, ...tail, 0, 0, 0, 0]), 'a.zip', 'application/zip')), true)
  assert.equal(await validateMime(file('PK but not really', 'a.zip', 'application/zip')), false)
  assert.equal(await validateMime(file('<svg/>', 'x.png', 'image/png')), false)
})

// ── Names and headers ────────────────────────────────────────────────────────
await test('zip entries keep every language, never escape the folder, and never overwrite each other', () => {
  const zip = new files.ZipBuilder()
  for (const n of ['résumé 日本.pdf', 'हिन्दी.txt', '../../etc/passwd', '..\\..\\win.ini', '..', 'a:b?.txt', 'constructor', '__proto__', 'same.txt', 'same.txt', 'same.txt', 'folder/same.txt', '.env', '.env']) zip.add(n, strToU8(n))
  const out = unzipSync(zip.build())
  assert.equal(Object.keys(out).length, 14, 'no file may be lost')
  assert.equal(zip.size, 14)
  for (const n of ['résumé 日本.pdf', 'हिन्दी.txt', 'passwd', 'win.ini', 'file', 'a_b_.txt', 'constructor', '_proto_', 'same.txt', 'same (2).txt', 'same (3).txt', 'same (4).txt', '.env', '.env (2)']) assert.ok(n in out, `${n} missing from ${Object.keys(out)}`)
  assert.equal(strFromU8(out['same (4).txt']), 'folder/same.txt')
  for (const n of Object.keys(out)) assert.ok(!/[\\/]|^\.\.?$/.test(n), n)
})

await test('download headers survive hostile names and types', () => {
  for (const name of ['a"b.txt', 'x\r\nSet-Cookie: a=1', '日本😀.txt', 'half \ud83d emoji.txt', '../../x', '', "it's (1)*.txt", 'n'.repeat(5000)]) {
    const value = files.contentDisposition('attachment', name)
    new Headers({ 'Content-Disposition': value })
    assert.match(value, /^attachment; filename="[\w.-]*"; filename\*=UTF-8''[\w.%~-]+$/, name)
  }
  assert.match(files.contentDisposition('inline', 'résumé.pdf'), /filename="resume\.pdf"/)
  for (const bad of ['a\r\nb', 'text', 'text/html\nX: y', '', null, undefined, 'é/é', 'a/' + 'b'.repeat(300)]) assert.equal(files.safeMime(bad), 'application/octet-stream')
  assert.equal(files.safeMime('text/plain; charset=utf-8'), 'text/plain; charset=utf-8')
  for (const active of ['text/html', 'image/svg+xml', 'application/xhtml+xml', 'text/xml', 'application/javascript']) assert.ok(files.isActiveContent(active), active)
  for (const inert of ['image/png', 'application/pdf', 'video/mp4', 'text/plain']) assert.ok(!files.isActiveContent(inert), inert)
})

await test('a big-file name cut through an emoji still makes a working download link', () => {
  const name = cleanFileName('a'.repeat(149) + '😀.zip')
  assert.ok(name.isWellFormed())
  attachmentDisposition(name)
  attachmentDisposition(cleanFileName('\ud83d.txt'))
  assert.equal(cleanFileName('ok 😀.zip'), 'ok 😀.zip')
})

await test('byte ranges: middle, open-ended, suffix, past the end, nonsense', async () => {
  const data = strToU8('0123456789').buffer.slice(0)
  const ask = async (range) => {
    const res = files.bytesResponse(new Request('https://x/', range ? { headers: { Range: range } } : {}), data, { 'Content-Type': 'video/mp4' })
    return [res.status, res.headers.get('Content-Range'), await res.text()]
  }
  assert.deepEqual(await ask(), [200, null, '0123456789'])
  assert.deepEqual(await ask('bytes=2-4'), [206, 'bytes 2-4/10', '234'])
  assert.deepEqual(await ask('bytes=7-'), [206, 'bytes 7-9/10', '789'])
  assert.deepEqual(await ask('bytes=-3'), [206, 'bytes 7-9/10', '789'])
  assert.deepEqual(await ask('bytes=0-999'), [206, 'bytes 0-9/10', '0123456789'])
  assert.deepEqual(await ask('bytes=10-'), [416, 'bytes */10', ''])
  for (const odd of ['bytes=-', 'bytes=a-b', 'bytes=1-2,4-5', 'lines=1-2']) assert.equal((await ask(odd))[0], 200, odd)
})

// ── CORS ─────────────────────────────────────────────────────────────────────
await test('only real hosts are allowed origins, not lookalikes', () => {
  const site = 'https://clip.foo.ng'
  for (const ok of [site, 'http://localhost:5199', 'http://127.0.0.1:5173', 'https://x.clip-1pm.pages.dev']) assert.ok(isAllowedOrigin(ok, site), ok)
  for (const bad of ['', 'null', 'https://localhost.evil.com', 'https://evil.com/?localhost', 'https://notfoo.ng', 'https://foo.ng.evil.com', 'http://x.pages.dev', 'garbage']) assert.ok(!isAllowedOrigin(bad, site), bad)
})

// ── Analytics ────────────────────────────────────────────────────────────────
await test('analytics paths: trailing slashes match, and nothing private or endless is stored', () => {
  assert.equal(sanitizePath('/about/'), '/about')
  assert.equal(sanitizePath('/'), '/')
  assert.equal(sanitizePath('/guides/send-files/'), '/guides/send-files')
  assert.equal(sanitizePath('/guides/' + 'x'.repeat(5000)), '/other')
  assert.equal(sanitizePath('/my-secret-slug/'), '/:slug')
  assert.equal(sanitizePath('/my-secret-slug#frag'), '/:slug')
})

await test('views older than 30 days are summed up and then deleted by the scheduled job', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(':memory:')
  const sql = { exec(query, ...params) {
    const stmt = db.prepare(query)
    if (/^\s*SELECT/i.test(query)) { const rows = stmt.all(...params); return { toArray: () => rows, [Symbol.iterator]: () => rows[Symbol.iterator]() } }
    const { changes } = stmt.run(...params)
    return { toArray: () => [], rowsWritten: Number(changes), [Symbol.iterator]: () => [][Symbol.iterator]() }
  } }
  const store = new AnalyticsStore({ storage: { sql } }, {})
  const now = new Date('2026-12-23T12:00:00Z')
  for (const [date, visitor] of [['2026-10-01', 'a'], ['2026-10-01', 'a'], ['2026-10-01', 'b'], ['2026-10-02', 'c'], ['2026-11-23', 'd'], ['2026-12-23', 'e']]) {
    await store.recordEvent({ date, path: '/', visitorHash: visitor })
  }
  assert.deepEqual(await store.maintain(now), { rolledUp: 2 })
  assert.deepEqual(db.prepare('SELECT DISTINCT date FROM views ORDER BY date').all().map((r) => r.date), ['2026-11-23', '2026-12-23'])
  const day = db.prepare("SELECT total_views, unique_visitors FROM daily_rollups WHERE date = '2026-10-01'").get()
  assert.deepEqual([day.total_views, day.unique_visitors], [3, 2])
  assert.deepEqual(await store.maintain(now), { rolledUp: 0 }, 'a second run must not touch the sums')
  assert.equal(db.prepare('SELECT COUNT(*) n FROM daily_rollups').get().n, 2)
})

await test('the scheduled job runs analytics upkeep', async () => {
  let upkeep = 0
  const pending = []
  await app.scheduled({}, { ANALYTICS_DO: { idFromName: (n) => n, get: () => ({ maintain: async () => { upkeep++ } }) } }, { waitUntil: (p) => pending.push(p) })
  await Promise.all(pending)
  assert.equal(upkeep, 1)
})

// ── Markdown math ────────────────────────────────────────────────────────────
await test('code is never rewritten as math; real math outside code still is', () => {
  const same = [
    '```json\n[\n  "a-b=c",\n  "x+y"\n]\n```',
    '~~~\n[\nx = 1\n]\n~~~',
    '- item\n\n  ```js\n  [\n  a - b\n  ]\n  ```',
    '````md\n```\n[\nx=1\n]\n```\n````',
    'use `\\(x\\)` and ``\\[y\\]`` here',
    '```\n[\nnever closed = 1\n]',
    'plain text, [link](x) and a = b',
  ]
  for (const text of same) assert.equal(normalizeMathAndText(text), text)
  assert.equal(normalizeMathAndText('see \\(x^2\\) ok'), 'see $x^2$ ok')
  assert.match(normalizeMathAndText('[\nx = 1\n]'), /\$\$x = 1\$\$/)
  const mixed = normalizeMathAndText('\\(a\\)\n```\n\\(b\\)\n```\n\\(c\\)')
  assert.equal(mixed, '$a$\n```\n\\(b\\)\n```\n$c$')
  assert.equal(normalizeMathAndText(''), '')
})

// ── Live room lifetime (the real Durable Object, with a small in-memory runtime) ─────────────────
function makeRoom(saved) {
  const disk = saved instanceof Map ? saved : new Map(saved ? [['live_state', saved]] : [])
  const writes = []
  const kv = new Map()
  let ready
  const ctx = {
    alarm: null,
    blockConcurrencyWhile: (fn) => { ready = fn() },
    storage: {
      get: async (k) => structuredClone(disk.get(k)), put: async (k, v) => {
        for (const [key, value] of Object.entries(typeof k === 'string' ? { [k]: v } : k)) {
          if (typeof value === 'string' && value.length > 1_000_000) throw new Error('value over 2 MB')
          writes.push(key)
          disk.set(key, structuredClone(value))
        }
      },
      delete: async (keys) => { for (const k of [keys].flat()) disk.delete(k) },
      deleteAll: async () => disk.clear(), setAlarm: async (t) => { ctx.alarm = t },
    },
  }
  const room = new ClipRoom(ctx, { PASTE_KV: { put: async (k, v) => { kv.set(k, v) }, delete: async (k) => { kv.delete(k) }, get: async () => null } })
  const call = async (path, method = 'GET', body) => {
    await ready
    const res = await room.fetch(new Request(`https://clip-do/room/demo/${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body) }))
    const text = await res.text()
    return { status: res.status, json: text.startsWith('{') ? JSON.parse(text) : text }
  }
  return { room, ctx, disk, kv, call, writes }
}
const HOUR = 3600_000
const live = (ageMs) => `live_${Date.now() - ageMs}_abc123def456`

await test('an untouched copy of a clip expires with the clip and goes when it is deleted', async () => {
  const r = makeRoom()
  await r.call('seed', 'POST', { text: 'clip text', copyOf: { expiresAt: Date.now() + 10 * 60_000 } })
  assert.ok(r.ctx.alarm <= Date.now() + 10 * 60_000, 'the copy may not outlive the clip')
  await r.call('drop-copy', 'POST')
  assert.equal((await r.call('live-state')).json.exists, false)
  assert.equal(r.disk.size, 0)
})

await test('once somebody edits or hosts the pad it is theirs, and deleting the clip leaves it alone', async () => {
  for (const claim of [['append', { text: 'more' }], ['seed', { text: 'clip text' }], ['live-file', { file: { id: live(0), fileName: 'a.txt' } }]]) {
    const r = makeRoom()
    await r.call('seed', 'POST', { text: 'clip text', copyOf: { expiresAt: Date.now() + 10 * 60_000 } })
    await r.call(claim[0], 'POST', claim[1])
    assert.ok(r.ctx.alarm > Date.now() + 23 * HOUR, claim[0])
    await r.call('drop-copy', 'POST')
    assert.match((await r.call('live-state')).json.text, /clip text/, claim[0])
  }
})

await test('files whose bytes are gone are no longer listed or counted', async () => {
  const r = makeRoom({
    slug: 'demo', text: 'x', createdAt: 1, updatedAt: Date.now() - 3 * HOUR, expiresAt: Date.now() + HOUR, clipFilesUntil: Date.now() - HOUR,
    files: [{ id: live(25 * HOUR), fileName: 'old', fileSize: 5 }, { id: live(HOUR), fileName: 'new', fileSize: 7 }, { id: 'f_1', fileName: 'from clip', fileSize: 9 }],
  })
  const { json } = await r.call('live-state')
  assert.deepEqual(json.files.map((f) => f.fileName), ['new'])
  assert.equal(json.totalFileSize, 7)
})

await test('a pad far bigger than one stored value survives a restart, shrinks cleanly and rewrites little', async () => {
  const r = makeRoom()
  const text = '☃é'.repeat(1_500_000)
  await r.call('seed', 'POST', { text })
  assert.equal((await makeRoom(r.disk).call('live-state')).json.text, text)
  r.writes.length = 0
  await r.call('append', 'POST', { text: 'one more line' })
  assert.ok(r.writes.length <= 3, `an edit at the end wrote ${r.writes.length} values`)
  assert.equal((await makeRoom(r.disk).call('live-state')).json.text, `${text}\n\none more line`)
  r.room.doc.replaceAll('short')
  await r.room.persistLiveState()
  assert.deepEqual([...r.disk.keys()].filter((k) => k.startsWith('live_text')), [])
  assert.equal((await makeRoom(r.disk).call('live-state')).json.text, 'short')
})

await test('junk sent to a room never breaks it', async () => {
  const r = makeRoom()
  for (const body of [{ files: [null, 1, 'x', {}, { id: 5 }, { id: 'a' }] }, { text: { a: 1 } }, { text: 5 }, null, [], { files: 'no' }]) await r.call('seed', 'POST', body)
  assert.equal((await r.call('live-state')).status, 200)
  await r.call('seed', 'POST', { text: 'fine', files: [{ id: 'f_1', fileName: 'ok.txt', fileSize: -5, extra: 'dropped' }] })
  const { json } = await r.call('live-state')
  assert.equal(json.text, 'fine')
  assert.deepEqual(json.files, [{ id: 'f_1', fileName: 'ok.txt', fileMime: 'application/octet-stream', fileSize: 0 }])
  assert.equal((await r.call('seed', 'POST', { text: 'x'.repeat(5_000_001) })).status, 200, 'a room with text keeps it')
  assert.equal((await makeRoom().call('seed', 'POST', { text: 'x'.repeat(5_000_001) })).status, 400)
})

await test('a room cannot be locked without a password hash', async () => {
  const r = makeRoom()
  for (const body of [{ isProtected: true }, { isProtected: true, authHash: '' }, { isProtected: true, authHash: 5 }, { isProtected: true, authHash: 'h', salt: {} }]) {
    assert.equal((await r.call('security', 'POST', body)).status, 400, JSON.stringify(body))
  }
  assert.equal((await r.call('live-state')).json.isProtected, false)
  assert.equal((await r.call('security', 'POST', { isProtected: true, authHash: 'h', salt: 's' })).status, 200)
  assert.equal((await r.call('security', 'POST', { isProtected: false, currentHash: 'h' })).status, 200)
})

await test('ending a room really ends it, even with an edit waiting to be saved', async () => {
  const r = makeRoom()
  await r.call('seed', 'POST', { text: 'bye' })
  r.room.schedulePersist()
  await r.call('terminate', 'DELETE')
  await new Promise((done) => setTimeout(done, 700))
  assert.equal(r.disk.size, 0, 'the pending save must not bring the room back')
  assert.equal((await r.call('live-state')).json.exists, false)
})

await test('a pad somebody still has open is not wiped after a quiet day', async () => {
  const r = makeRoom()
  await r.call('seed', 'POST', { text: 'still here' })
  r.room.sockets.add({ send() {} })
  await r.room.alarm()
  assert.equal((await r.call('live-state')).json.text, 'still here')
  assert.ok(r.ctx.alarm > Date.now())
  r.room.sockets.clear()
  await r.room.alarm()
  assert.equal((await r.call('live-state')).json.exists, false)
  assert.equal(r.kv.size, 0)
})

// ── Source guards for browser-only code ──────────────────────────────────────
await test('client guards: no admin key in links, no double uploads, POST survives the redirect', () => {
  const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')
  assert.ok(!/[?&]key=/.test(read('frontend/src/lib/api.ts')), 'the admin key belongs in the Authorization header only')
  for (const page of ['CreatePage', 'EditPage', 'ViewPage']) assert.ok(!/append\('file',/.test(read(`frontend/src/pages/${page}.tsx`)), `${page} sends each file once`)
  assert.match(read('frontend/public/_redirects'), /^\/api\/\* .* 307\r?$/m, 'a 302 turns the documented curl upload into a GET')
})

console.log(`\n  ${passed} passed, ${failed} failed\n`)
process.exit(failed ? 1 : 0)
