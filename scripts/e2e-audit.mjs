/**
 * Hostile and edge-case checks against a REAL worker: what a stranger, a flaky client or an odd file can do.
 *
 *   1. cd worker && npx wrangler dev --local --port 8787
 *   2. node scripts/e2e-audit.mjs            (optionally: API=http://127.0.0.1:8787)
 */
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { strFromU8, unzipSync } = createRequire(new URL('../frontend/package.json', import.meta.url))('fflate')
const { encryptContent, encryptFile } = await import('../frontend/src/lib/crypto.ts')

const API = process.env.API || 'http://127.0.0.1:8787'
if (!/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(`${API}/`)) throw new Error('This suite attacks the worker it talks to: run it against a local one only.')

// The worker limits requests per client IP, so every request comes from a new one unless a test says otherwise
let ipCounter = Math.floor(Math.random() * 1e7)
const newIp = () => { ipCounter++; return `10.${(ipCounter >> 16) & 255}.${(ipCounter >> 8) & 255}.${ipCounter & 255}` }
const call = (path, init = {}) => fetch(API + path, { ...init, headers: { 'CF-Connecting-IP': newIp(), ...init.headers } })
const json = (path, body, method = 'POST', headers = {}) =>
  call(path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) })
const uid = () => `au-${randomUUID().slice(0, 12)}`
const file = (body, name, type = 'text/plain') => new File([body], name, { type })
const sha = (pass, salt) => createHash('sha256').update(`${pass}:${salt}`).digest('hex')
const CODE = 'audit-code'

async function send(method, path, fields, files) {
  const form = new FormData()
  for (const [k, v] of Object.entries({ editCode: CODE, ...fields })) for (const one of [v].flat()) form.append(k, one)
  for (const f of files) form.append('files', f)
  const res = await call(path, { method, body: form })
  return { status: res.status, body: await res.json().catch(() => null) }
}
const create = (fields = {}, files = []) => send('POST', '/api/entry', fields, files)
const edit = (slug, fields = {}, files = []) => send('PATCH', `/api/entry/${slug}`, fields, files)
const entry = async (slug) => (await call(`/api/entry/${slug}`, { headers: { Accept: 'application/json' } })).json()
const room = async (slug) => (await call(`/api/live/${slug}`)).json()
const lock = async (slug, pass) => json(`/api/live/${slug}/security`, { isProtected: true, salt: 'salt', authHash: sha(pass, 'salt') })
async function upload(slug, f, headers = {}) {
  const form = new FormData()
  form.append('file', f)
  const res = await call(`/api/live/${slug}/upload`, { method: 'POST', body: form, headers })
  return { status: res.status, body: await res.json() }
}

let passed = 0
let failed = 0
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  \x1b[32m✓\x1b[0m ${name}`) }
  catch (err) { failed++; console.error(`  \x1b[31m✗\x1b[0m ${name}\n    ${err.stack || err}`) }
}

console.log('\n\x1b[1mStrangers\x1b[0m')
await test("nobody can delete a clip's files through the Live Pad routes", async () => {
  const slug = uid()
  await create({ slug }, [file('one', 'a.txt'), file('two', 'b.txt')])
  const ids = (await entry(slug)).files.map((f) => f.id)
  await room(slug) // opens a pad copy that lists the same files
  await call(`/api/live/${slug}/file/${ids[0]}`, { method: 'DELETE' })
  await json(`/api/live/${slug}/files/delete`, { fileIds: ids })
  assert.equal((await room(slug)).files.length, 0, 'they leave the pad')
  assert.equal(await (await call(`/f/${slug}?id=${ids[0]}`)).text(), 'one', 'but stay in the clip')
  assert.equal(await (await call(`/f/${slug}?id=${ids[1]}`)).text(), 'two')
})

await test('a locked pad takes nothing and tells nothing without its password', async () => {
  const slug = uid()
  assert.equal((await lock(slug, 'right')).status, 200)
  for (const h of [{}, { 'x-password': 'wrong' }, { 'x-auth-hash': 'junk' }]) {
    assert.equal((await json(`/api/live/${slug}/seed`, { text: 'intruder' }, 'POST', h)).status, 401)
    assert.equal((await json(`/api/live/${slug}/append`, { text: 'intruder' }, 'POST', h)).status, 401)
    assert.equal((await upload(slug, file('x', 'x.txt'), h)).status, 401)
    assert.equal((await call(`/api/live/${slug}/zip`, { headers: h })).status, 401)
  }
  assert.equal((await json(`/api/live/${slug}/seed`, { text: 'mine' }, 'POST', { 'x-password': 'right' })).status, 200)
  assert.equal((await room(slug)).text, '')
  assert.equal((await (await json(`/api/live/${slug}/auth`, { hash: sha('right', 'salt') })).json()).text, 'mine')
})

await test('edit codes and room passwords cannot be guessed at speed', async () => {
  const slug = uid()
  await create({ slug, content: 'x' })
  await lock(`${slug}-pad`, 'right')
  const from = { 'CF-Connecting-IP': newIp() }
  const guess = async (fn, times) => { const seen = []; for (let i = 0; i < times; i++) seen.push((await fn(i)).status); return seen }
  const codes = await guess((i) => json(`/api/entry/${slug}/verify`, { editCode: `guess${i}` }, 'POST', from), 22)
  assert.deepEqual([codes[0], codes.at(-1)], [200, 429])
  const rooms = await guess((i) => json(`/api/live/${slug}-pad/auth`, { hash: `guess${i}` }, 'POST', from), 22)
  assert.deepEqual([rooms[0], rooms.at(-1)], [401, 429])
  const viaHeader = await call(`/api/live/${slug}-pad/zip`, { headers: { ...from, 'x-password': 'right' } })
  assert.equal(viaHeader.status, 401, 'the other routes share the same limit')
  assert.equal((await json(`/api/entry/${slug}/verify`, { editCode: CODE })).status, 200, 'other people are not affected')
})

await test('using the right room password many times is never limited', async () => {
  const slug = uid()
  await lock(slug, 'right')
  const from = { 'CF-Connecting-IP': newIp(), 'x-password': 'right' }
  for (let i = 0; i < 25; i++) assert.equal((await call(`/api/live/${slug}/zip`, { headers: from })).status, 200)
})

await test('an uploaded page or script never opens as one', async () => {
  const slug = uid()
  const { body } = await upload(slug, file('<script>alert(1)</script>', 'x.txt'))
  for (const mime of ['text/html', 'image/svg+xml', 'application/xhtml+xml', 'text/xml']) {
    const res = await call(`/api/live/${slug}/file/${body.file.id}?mime=${encodeURIComponent(mime)}&name=x`)
    assert.match(res.headers.get('content-disposition'), /^attachment/, mime)
  }
  const plain = await call(`/api/live/${slug}/file/${body.file.id}?name=x.txt`)
  assert.match(plain.headers.get('content-disposition'), /^inline/)
  assert.equal((await call(`/api/live/${slug}/file/${body.file.id}?mime=a%0d%0aX:1&name=%F0%9F%98%80%0d%0a.txt`)).status, 200)
})

await test('lookalike sites are not allowed origins', async () => {
  for (const origin of ['https://localhost.evil.com', 'https://evil.com/?localhost', 'https://notfoo.ng']) {
    const res = await call('/api/health', { headers: { Origin: origin } })
    assert.notEqual(res.headers.get('access-control-allow-origin'), origin)
  }
})

console.log('\n\x1b[1mBroken input\x1b[0m')
await test('no malformed body causes a server error', async () => {
  const slug = uid()
  await create({ slug, content: 'x' })
  const routes = [['POST', `/api/entry/${slug}/verify`], ['DELETE', `/api/entry/${slug}`], ['PATCH', `/api/entry/${slug}`], ['POST', '/api/entry'],
    ['POST', '/api/analytics/event'], ['POST', '/api/big/start'], ...['seed', 'security', 'append', 'auth', 'upload', 'files/delete'].map((r) => ['POST', `/api/live/${slug}-pad/${r}`])]
  const bodies = ['', 'null', '[]', '5', '"x"', '{', '{"editCode":{"a":1}}', '{"editCode":[]}', '{"text":{"a":1}}', '{"text":7}', '{"files":[null,1,{}]}', '{"fileIds":[null,{}]}', '{"isProtected":true}', '{"path":5,"referrer":{}}', '\u0000']
  await Promise.all(routes.map(async ([method, path]) => {
    for (const body of bodies) {
      const res = await json(path, body, method)
      assert.ok(res.status < 500 || (path === '/api/big/start' && res.status === 503), `${method} ${path} ${body} answered ${res.status}`)
    }
  }))
  assert.equal((await entry(slug)).content, 'x')
  assert.equal((await call(`/api/live/${slug}-pad`)).status, 200, 'the pad still opens')
})

await test('a lifetime that cannot be honoured is refused, not turned into forever', async () => {
  for (const ttl of ['30', '-5', 'abc', '3600abc', '1e9', '99999999']) assert.equal((await create({ content: 'x', ttl })).body.error, 'invalid_ttl', ttl)
  for (const ttl of ['60', '2592000', 'permanent', '']) assert.equal((await create({ content: 'x', ttl })).status, 201, ttl)
})

console.log('\n\x1b[1mFiles\x1b[0m')
await test('a removed file is gone, including from the short link', async () => {
  const slug = uid()
  await create({ slug }, [file('REMOVED', 'a.txt'), file('kept', 'b.txt')])
  const [first, second] = (await entry(slug)).files
  assert.equal((await edit(slug, { keepFileIds: second.id })).status, 200)
  const res = await call(`/f/${slug}`)
  assert.match(res.headers.get('content-disposition'), /b\.txt/)
  assert.equal(await res.text(), 'kept')
  assert.equal((await call(`/f/${slug}?id=${first.id}`)).status, 404)
})

await test('a refused edit changes nothing', async () => {
  const slug = uid()
  await create({ slug, content: 'text' }, [file('important', 'a.txt')])
  const before = await entry(slug)
  const bad = [
    [{ removeFile: 'true' }, [file('not a png', 'x.png', 'image/png')], 'mime_mismatch'],
    [{ keepFileIds: '__none__' }, [file(new Uint8Array(25 * 1024 * 1024 + 1), 'big.bin', '')], 'file_too_large'],
    [{ removeFile: 'true', content: 'a'.repeat(2 * 1024 * 1024 + 1) }, [], 'text_too_large'],
    [{ removeFile: 'true', bundleId: 'zzzzzzzzzz' }, [], null],
  ]
  for (const [fields, files, error] of bad) {
    const res = await edit(slug, fields, files)
    assert.equal(res.status, 400)
    if (error) assert.equal(res.body.error, error)
  }
  const after = await entry(slug)
  assert.deepEqual([after.content, after.files, after.updatedAt], [before.content, before.files, before.updatedAt])
  assert.equal(await (await call(`/f/${slug}`)).text(), 'important')
})

await test('odd but valid files are kept: same name and size, empty, any language', async () => {
  const slug = uid()
  await create({ slug, content: 'note' }, [file('aaaa', 'index.js'), file('bbbb', 'index.js'), file('', '.gitkeep'), file('hi', 'résumé 日本.txt'), file('c', 'constructor')])
  const { files } = await entry(slug)
  assert.deepEqual(files.map((f) => f.fileName), ['index.js', 'index.js', '.gitkeep', 'résumé 日本.txt', 'constructor'])
  assert.equal(await (await call(`/f/${slug}?id=${files[1].id}`)).text(), 'bbbb')
  const zip = unzipSync(new Uint8Array(await (await call(`/z/${slug}.zip`)).arrayBuffer()))
  assert.deepEqual(Object.keys(zip).sort(), [`${slug}.txt`, 'index.js', 'index (2).js', '.gitkeep', 'résumé 日本.txt', 'constructor'].sort())
  assert.equal(strFromU8(zip['index (2).js']), 'bbbb')
})

await test('/r/ prints the text of a clip that also has files', async () => {
  const slug = uid()
  await create({ slug, content: 'THE NOTE' }, [file('FILE', 'a.txt')])
  assert.equal(await (await call(`/r/${slug}`)).text(), 'THE NOTE')
  const only = uid()
  await create({ slug: only }, [file('FILE', 'a.txt')])
  assert.equal(await (await call(`/r/${only}`)).text(), 'FILE')
  await edit(slug, { removeFile: 'true', content: '' })
  assert.equal((await call(`/r/${slug}`)).status, 200, 'an emptied text clip is empty, not missing')
})

await test('video can be seeked: byte ranges on clip and pad files', async () => {
  const slug = uid()
  await create({ slug }, [file('0123456789', 'v.webm', 'video/webm')])
  const pad = (await upload(uid(), file('0123456789', 'v.webm', 'video/webm')))
  assert.equal(pad.status, 200)
  const res = await call(`/f/${slug}`, { headers: { Range: 'bytes=3-5' } })
  assert.deepEqual([res.status, res.headers.get('content-range'), await res.text()], [206, 'bytes 3-5/10', '345'])
})

await test('files never outlive their clip, and editing keeps a files-only clip alive', async () => {
  const short = uid()
  await create({ slug: short, ttl: '600' }, [file('x', 'a.txt')])
  const s = await entry(short)
  assert.ok(s.fileExpiresAt <= s.expiresAt)
  const long = uid()
  await create({ slug: long, ttl: '604800' }, [file('x', 'a.txt')])
  const before = await entry(long)
  await edit(long, {}, [file('y', 'b.txt')])
  const after = await entry(long)
  assert.equal(after.files.length, 2)
  assert.equal(after.expiresAt, before.expiresAt)
  assert.equal(after.fileExpiresAt, before.fileExpiresAt)
})

console.log('\n\x1b[1mPassword-locked clips\x1b[0m')
await test('large text and files: ciphertext without the password, everything with it', async () => {
  const slug = uid()
  const text = 'secret line ✓\n'.repeat(20_000)
  const { status } = await create({ slug, content: await encryptContent(text, 'pw 1&') }, [await encryptFile(file('inside', 'plan.txt'), 'pw 1&')])
  assert.equal(status, 201)
  assert.ok(!(await (await call(`/r/${slug}`)).text()).includes('secret line'))
  assert.equal((await call(`/r/${slug}?pass=nope`)).status, 401)
  assert.equal(await (await call(`/r/${slug}?pass=${encodeURIComponent('pw 1&')}`)).text(), text)
  assert.equal((await call(`/f/${slug}?pass=nope`)).status, 401)
  const zip = unzipSync(new Uint8Array(await (await call(`/z/${slug}.zip`, { headers: { 'x-password': 'pw 1&' } })).arrayBuffer()))
  assert.equal(strFromU8(zip['plan.txt']), 'inside')
  assert.equal(strFromU8(zip[`${slug}.txt`]), text)
})

await test('a files-only locked clip does not leak its internal marker', async () => {
  const slug = uid()
  await create({ slug, content: await encryptContent('{"file_lock":true}', 'pw') }, [await encryptFile(file('inside', 'plan.txt'), 'pw')])
  assert.equal(await (await call(`/r/${slug}?pass=pw`)).text(), 'inside')
  const zip = unzipSync(new Uint8Array(await (await call(`/z/${slug}?pass=pw`)).arrayBuffer()))
  assert.deepEqual(Object.keys(zip), ['plan.txt'])
})

console.log('\n\x1b[1mTerminal and Live Pads\x1b[0m')
await test('the upload commands shown on every clip work', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'clip-cli-'))
  try {
    writeFileSync(join(dir, 'yourfile.txt'), 'héllo from the terminal\n')
    for (const [part, expected] of [['content=<yourfile.txt', 'text'], ['content=@yourfile.txt', 'text'], ['files=@yourfile.txt', 'file']]) {
      const out = execFileSync('curl', ['-s', '-L', '-X', 'POST', `${API}/api/entry`, '-H', `CF-Connecting-IP: ${newIp()}`, '-F', `type=${expected}`, '-F', part, '-F', 'editCode=YourSecret', '-F', 'ttl=86400'], { cwd: dir, encoding: 'utf8' })
      const { slug } = JSON.parse(out)
      assert.ok(slug, `${part}: ${out}`)
      assert.equal(await (await call(`/r/${slug}`)).text(), 'héllo from the terminal\n', part)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('deleting a clip deletes the pad copy that was opened from it, but not a pad people worked in', async () => {
  const [copied, worked] = [uid(), uid()]
  for (const slug of [copied, worked]) {
    await create({ slug, content: 'SECRET' })
    assert.equal((await room(slug)).text, 'SECRET')
  }
  await json(`/api/live/${worked}/append`, { text: 'our notes' })
  for (const slug of [copied, worked]) assert.equal((await json(`/api/entry/${slug}`, { editCode: CODE }, 'DELETE')).status, 200)
  await new Promise((r) => setTimeout(r, 400))
  assert.equal((await room(copied)).text, '')
  assert.match((await room(worked)).text, /our notes/)
})

await test('a big pad keeps its text', async () => {
  const slug = uid()
  for (let i = 0; i < 6; i++) assert.equal((await json(`/api/live/${slug}/append`, { text: '☃'.repeat(90_000) })).status, 200)
  assert.equal((await room(slug)).text.length, 6 * 90_000 + 5 * 2)
})

console.log(`\n  ${passed} passed, ${failed} failed\n`)
process.exit(failed ? 1 : 0)
