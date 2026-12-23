/**
 * Comprehensive Production Regression Test Suite for Clip
 *
 * Tests full Worker HTTP routing & middleware via `app.fetch()`, all Clip CRUD/file/ZIP/TTL
 * edge cases, Rate Limiting, `worker/src/9ai` gateway + public stub fallback, Clip Beam
 * ICE/TURN/IPv6 contracts, Big File validation guards, SEO data integrity, and repo hygiene.
 *
 * Run with: node scripts/test-production-suite.mjs   (also part of `npm test`)
 */
import { register } from 'node:module'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

// Provide `cloudflare:workers` DurableObject shim and resolve extensionless TS imports from worker/src
register(`data:text/javascript,
export async function resolve(specifier, context, nextResolve) {
  if (specifier === "cloudflare:workers") {
    return {
      url: "data:text/javascript,export class DurableObject{constructor(ctx,env){this.ctx=ctx;this.env=env;}}",
      shortCircuit: true
    };
  }
  try {
    return await nextResolve(specifier, context);
  } catch (err) {
    if ((specifier.startsWith("./") || specifier.startsWith("../")) && !specifier.endsWith(".ts") && !specifier.endsWith(".js") && !specifier.endsWith(".mjs")) {
      try {
        return await nextResolve(specifier + ".ts", context);
      } catch {}
      try {
        return await nextResolve(specifier + "/index.ts", context);
      } catch {}
    }
    throw err;
  }
}
`)

const workerAppMod = await import('../worker/src/index.ts')
const app = workerAppMod.default
const stubNineAi = await import('../worker/src/9ai/handler.stub.ts')
const { strictCors } = await import('../worker/src/lib/cors.ts')
const { securityHeaders } = await import('../worker/src/lib/headers.ts')
const { checkRateLimit } = await import('../worker/src/lib/rateLimit.ts')
const { lobbyGroupForIp } = await import('../worker/src/lib/beamLobby.ts')
const { extractTurnRelays, meteredHost } = await import('../worker/src/lib/beam.ts')

let passed = 0
let failed = 0

async function test(name, fn) {
  try {
    await fn()
    passed++
    console.log(`  \x1b[32m✓\x1b[0m ${name}`)
  } catch (err) {
    failed++
    console.error(`  \x1b[31m✗\x1b[0m ${name}`)
    console.error(`    ${err?.stack || err}`)
  }
}

// ── In-memory KV & Stub DO harness ──────────────────────────────────────────────

function createMemoryKV() {
  const store = new Map()
  return {
    _store: store,
    async get(key, type) {
      const rec = store.get(key)
      if (!rec) return null
      if (rec.expiresAt && Date.now() > rec.expiresAt) {
        store.delete(key)
        return null
      }
      if (type === 'arrayBuffer') {
        if (rec.value instanceof ArrayBuffer) return rec.value.slice(0)
        if (ArrayBuffer.isView(rec.value)) {
          return rec.value.buffer.slice(rec.value.byteOffset, rec.value.byteOffset + rec.value.byteLength)
        }
        return new TextEncoder().encode(String(rec.value)).buffer
      }
      if (type === 'json') {
        return typeof rec.value === 'string' ? JSON.parse(rec.value) : rec.value
      }
      return typeof rec.value === 'string' ? rec.value : String(rec.value)
    },
    async getWithMetadata(key, type) {
      const rec = store.get(key)
      if (!rec) return { value: null, metadata: null }
      const value = await this.get(key, type)
      return { value, metadata: rec.metadata ?? null }
    },
    async put(key, value, opts = {}) {
      let stored = value
      if (value instanceof ArrayBuffer) {
        stored = value.slice(0)
      } else if (ArrayBuffer.isView(value)) {
        stored = value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)
      }
      const expiresAt = opts.expirationTtl ? Date.now() + opts.expirationTtl * 1000 : null
      store.set(key, { value: stored, metadata: opts.metadata ?? null, expiresAt })
    },
    async delete(key) {
      store.delete(key)
    },
    async list({ prefix = '' } = {}) {
      const keys = []
      for (const [name, rec] of store.entries()) {
        if (name.startsWith(prefix)) keys.push({ name, metadata: rec.metadata })
      }
      return { keys, list_complete: true, cursor: '' }
    },
  }
}

function createStubDO() {
  return {
    calls: [],
    idFromName(name) { return name },
    get(id) {
      const calls = this.calls
      return {
        async fetch(input, init) {
          const url = typeof input === 'string' ? input : input.url
          const method = (typeof input === 'object' && input.method) || init?.method || 'GET'
          calls.push({ id, url, method })
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        },
      }
    },
  }
}

function makeEnv(overrides = {}) {
  return {
    PASTE_KV: createMemoryKV(),
    FRONTEND_ORIGIN: 'https://clip.foo.ng',
    APP_PEPPER: 'test-pepper-production-suite',
    ADMIN_SECRET: 'test-admin-secret-suite',
    CLIP_DO: createStubDO(),
    BEAM_DO: createStubDO(),
    BEAM_LOBBY_DO: createStubDO(),
    BIG_DO: createStubDO(),
    ANALYTICS_DO: createStubDO(),
    ...overrides,
  }
}

const dummyCtx = {
  waitUntil() {},
  passThroughOnException() {},
}

let reqIpSeq = 1
function nextIp() {
  reqIpSeq++
  return `198.51.100.${(reqIpSeq % 250) + 1}`
}

async function callApp(pathOrReq, env, init = {}) {
  const req = pathOrReq instanceof Request
    ? pathOrReq
    : new Request(`https://clip-worker.test${pathOrReq}`, {
        ...init,
        headers: {
          'CF-Connecting-IP': nextIp(),
          ...(init.headers || {}),
        },
      })
  return app.fetch(req, env, dummyCtx)
}

// ── 1. Security Headers, CORS & Health Tests ────────────────────────────────────

console.log('\n\x1b[1m1. Worker Security Headers, CORS & Core Health\x1b[0m')

await test('GET /api/health returns 200 + all OWASP security headers', async () => {
  const env = makeEnv()
  const res = await callApp('/api/health', env)
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { ok: true })
  assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff')
  assert.equal(res.headers.get('X-Frame-Options'), 'DENY')
  assert.equal(res.headers.get('Referrer-Policy'), 'no-referrer')
  assert.ok(res.headers.get('Content-Security-Policy')?.includes("frame-ancestors 'none'"))
  assert.ok(res.headers.get('Permissions-Policy')?.includes('camera=()'))
})

await test('strictCors echoes allowed origins and locks unknown origins to configuredOrigin', async () => {
  const env = makeEnv()
  const allowed1 = await callApp('/api/health', env, { headers: { Origin: 'https://clip.foo.ng' } })
  assert.equal(allowed1.headers.get('Access-Control-Allow-Origin'), 'https://clip.foo.ng')

  const allowed2 = await callApp('/api/health', env, { headers: { Origin: 'http://localhost:5173' } })
  assert.equal(allowed2.headers.get('Access-Control-Allow-Origin'), 'http://localhost:5173')

  const allowed3 = await callApp('/api/health', env, { headers: { Origin: 'https://preview.pages.dev' } })
  assert.equal(allowed3.headers.get('Access-Control-Allow-Origin'), 'https://preview.pages.dev')

  const blocked = await callApp('/api/health', env, { headers: { Origin: 'https://evil-attacker.com' } })
  assert.equal(blocked.headers.get('Access-Control-Allow-Origin'), 'https://clip.foo.ng')
  assert.notEqual(blocked.headers.get('Access-Control-Allow-Origin'), 'https://evil-attacker.com')
  assert.equal(typeof strictCors, 'function')
  assert.equal(typeof securityHeaders, 'function')
})

await test('GET /api/quote parses upstream quotes and gracefully returns 502 on upstream failure', async () => {
  const env = makeEnv()
  const realFetch = globalThis.fetch
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ data: { text: 'Stay shipped.', author: 'Clip' } }), { status: 200 })
    const ok = await callApp('/api/quote', env)
    assert.equal(ok.status, 200)
    assert.deepEqual(await ok.json(), { text: 'Stay shipped.', author: 'Clip' })

    globalThis.fetch = async () => new Response('down', { status: 500 })
    const fail = await callApp('/api/quote', env)
    assert.equal(fail.status, 502)
  } finally {
    globalThis.fetch = realFetch
  }
})

// ── 2. Clip CRUD, Files, ZIP, ETag, TTL & Protection Edge Cases ─────────────────

console.log('\n\x1b[1m2. Clip Entry Lifecycle, Validation & Protection Contracts\x1b[0m')

await test('Full CRUD + CRLF normalization + multi-file + ETag 304 + Edit/Delete cycle', async () => {
  const env = makeEnv()
  const fd = new FormData()
  fd.append('slug', 'suite-crud-1')
  fd.append('content', 'lineA\r\nlineB\r\n')
  fd.append('editCode', 'edit-pass-42')
  fd.append('files', new File(['hello-txt'], 'note.txt', { type: 'text/plain' }))
  fd.append('files', new File(['{"k":1}'], 'data.json', { type: 'application/json' }))

  const created = await callApp('/api/entry', env, { method: 'POST', body: fd })
  assert.equal(created.status, 201)
  const createJson = await created.json()
  assert.equal(createJson.slug, 'suite-crud-1')

  // Duplicate slug -> 409
  const fdDup = new FormData()
  fdDup.append('slug', 'suite-crud-1')
  fdDup.append('content', 'dup')
  fdDup.append('editCode', 'edit-pass-42')
  const dupRes = await callApp('/api/entry', env, { method: 'POST', body: fdDup })
  assert.equal(dupRes.status, 409)

  // Read JSON + CRLF normalization + polling 304 vs view 200
  const readRes = await callApp('/api/entry/suite-crud-1', env)
  assert.equal(readRes.status, 200)
  const etag = readRes.headers.get('ETag')
  assert.ok(etag, 'ETag header must be present')
  const readJson = await readRes.json()
  assert.equal(readJson.content, 'lineA\nlineB\n')
  assert.equal(readJson.files.length, 2)

  // Polling returns 304 Not Modified on matching ETag; regular view still returns 200 with view count
  const poll304 = await callApp('/api/entry/suite-crud-1?poll=true', env, { headers: { 'If-None-Match': etag } })
  assert.equal(poll304.status, 304)
  const view200 = await callApp('/api/entry/suite-crud-1', env, { headers: { 'If-None-Match': etag } })
  assert.equal(view200.status, 200)

  // Raw CLI route (/r/:slug) prints the text even when files are attached; /f/:slug serves the first file
  const rawMixedRes = await callApp('/r/suite-crud-1', env)
  assert.equal(rawMixedRes.status, 200)
  assert.equal(await rawMixedRes.text(), 'lineA\nlineB\n')
  const firstFileRes = await callApp('/f/suite-crud-1', env)
  assert.equal(firstFileRes.status, 200)
  assert.equal(await firstFileRes.text(), 'hello-txt')
  const file2Res = await callApp(`/api/entry/suite-crud-1/file?id=${encodeURIComponent(readJson.files[1].id)}`, env)
  assert.equal(file2Res.status, 200)
  assert.equal(await file2Res.text(), '{"k":1}')
  const zipRes = await callApp('/z/suite-crud-1', env)
  assert.equal(zipRes.status, 200)
  assert.equal(zipRes.headers.get('Content-Type'), 'application/zip')

  const textFd = new FormData()
  textFd.append('slug', 'suite-text-crlf')
  textFd.append('type', 'text')
  textFd.append('content', 'lineA\r\nlineB\r\n')
  textFd.append('editCode', 'edit-pass-42')
  assert.equal((await callApp('/api/entry', env, { method: 'POST', body: textFd })).status, 201)
  const rawTextRes = await callApp('/r/suite-text-crlf', env)
  assert.equal(rawTextRes.status, 200)
  assert.equal(await rawTextRes.text(), 'lineA\nlineB\n')
  const raw304 = await callApp('/r/suite-text-crlf', env, { headers: { 'If-None-Match': rawTextRes.headers.get('ETag') } })
  assert.equal(raw304.status, 304)

  // Verify edit code
  const vBad = await callApp('/api/entry/suite-crud-1/verify', env, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ editCode: 'wrong-code' }),
  })
  assert.deepEqual(await vBad.json(), { valid: false })

  const vOk = await callApp('/api/entry/suite-crud-1/verify', env, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ editCode: 'edit-pass-42' }),
  })
  assert.deepEqual(await vOk.json(), { valid: true })

  // PATCH with wrong editCode -> 403
  const fdBadPatch = new FormData()
  fdBadPatch.append('editCode', 'wrong-code')
  fdBadPatch.append('content', 'hacked')
  const patchBad = await callApp('/api/entry/suite-crud-1', env, { method: 'PATCH', body: fdBadPatch })
  assert.equal(patchBad.status, 403)

  // PATCH with right editCode updates text & removes one file
  const keepId = readJson.files[0].id
  const fdGoodPatch = new FormData()
  fdGoodPatch.append('editCode', 'edit-pass-42')
  fdGoodPatch.append('content', 'updated-body')
  fdGoodPatch.append('keepFileIds', keepId)
  const patchOk = await callApp('/api/entry/suite-crud-1', env, { method: 'PATCH', body: fdGoodPatch })
  assert.equal(patchOk.status, 200)

  const afterPatch = await (await callApp('/api/entry/suite-crud-1', env)).json()
  assert.equal(afterPatch.content, 'updated-body')
  assert.equal(afterPatch.files.length, 1)
  assert.equal(afterPatch.files[0].id, keepId)

  // DELETE with wrong code -> 403, then right code -> 200 & 404 on subsequent read
  const delBad = await callApp('/api/entry/suite-crud-1', env, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ editCode: 'wrong-code' }),
  })
  assert.equal(delBad.status, 403)

  const delOk = await callApp('/api/entry/suite-crud-1', env, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ editCode: 'edit-pass-42' }),
  })
  assert.equal(delOk.status, 200)
  assert.equal((await callApp('/api/entry/suite-crud-1', env)).status, 404)
})

await test('Validation rejects reserved slugs, bad edit codes, empty payload, and expired entries', async () => {
  const env = makeEnv()

  for (const reserved of ['beam', 'live', 'admin', 'guides', 'alternatives', 'es', 'share-target']) {
    const fd = new FormData()
    fd.append('slug', reserved)
    fd.append('content', 'hello')
    fd.append('editCode', 'valid123')
    const r = await callApp('/api/entry', env, { method: 'POST', body: fd })
    assert.equal(r.status, 400, `reserved slug "${reserved}" must return 400`)
  }

  // Missing content
  const emptyFd = new FormData()
  emptyFd.append('editCode', 'valid123')
  const emptyRes = await callApp('/api/entry', env, { method: 'POST', body: emptyFd })
  assert.equal(emptyRes.status, 400)

  // Oversize text (> 2 MB)
  const bigTextFd = new FormData()
  bigTextFd.append('editCode', 'valid123')
  bigTextFd.append('content', 'a'.repeat(2 * 1024 * 1024 + 10))
  const bigTextRes = await callApp('/api/entry', env, { method: 'POST', body: bigTextFd })
  assert.equal(bigTextRes.status, 400)
  assert.equal((await bigTextRes.json()).error, 'text_too_large')

  // Real AES-256-GCM encrypted entry: blocks wrong pass (401) & decrypts with right pass (200)
  const encSalt = globalThis.crypto.getRandomValues(new Uint8Array(16))
  const encIv = globalThis.crypto.getRandomValues(new Uint8Array(12))
  const rawKey = await globalThis.crypto.subtle.importKey('raw', new TextEncoder().encode('pw123'), 'PBKDF2', false, ['deriveKey'])
  const aesKey = await globalThis.crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: encSalt, iterations: 250_000, hash: 'SHA-256' },
    rawKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt'],
  )
  const cipher = new Uint8Array(await globalThis.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: encIv },
    aesKey,
    new TextEncoder().encode('top-secret-text'),
  ))
  const b64 = (u8) => Buffer.from(u8).toString('base64')
  const encryptedPayload = JSON.stringify({ encrypted: true, iv: b64(encIv), salt: b64(encSalt), ciphertext: b64(cipher) })

  const encFd = new FormData()
  encFd.append('slug', 'suite-locked')
  encFd.append('content', encryptedPayload)
  encFd.append('editCode', 'edit-pass-42')
  assert.equal((await callApp('/api/entry', env, { method: 'POST', body: encFd })).status, 201)
  const rawCiphertext = await (await callApp('/r/suite-locked', env)).text()
  assert.equal(JSON.parse(rawCiphertext).encrypted, true, 'must never leak plaintext without password')
  assert.equal((await callApp('/r/suite-locked?pass=wrong', env)).status, 401)
  const decryptedRes = await callApp('/r/suite-locked?pass=pw123', env)
  assert.equal(decryptedRes.status, 200)
  assert.equal(await decryptedRes.text(), 'top-secret-text')
  assert.equal((await callApp('/z/suite-locked?pass=wrong', env)).status, 401)
  assert.equal((await callApp('/z/suite-locked?pass=pw123', env)).status, 200)

  // Expired entry returns 404 and verify={valid:false}
  const stored = await env.PASTE_KV.get('entry:suite-locked', 'json')
  stored.expiresAt = Date.now() - 5000
  stored.isPermanent = false
  await env.PASTE_KV.put('entry:suite-locked', JSON.stringify(stored))
  assert.equal((await callApp('/api/entry/suite-locked', env)).status, 404)
  const verifyExpired = await callApp('/api/entry/suite-locked/verify', env, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ editCode: 'edit-pass-42' }),
  })
  assert.deepEqual(await verifyExpired.json(), { valid: false })
})

await test('Rate limiter enforces exact quota per IP and isolates distinct IPs', async () => {
  const kv = createMemoryKV()
  for (let i = 0; i < 10; i++) {
    const r = await checkRateLimit(kv, 'create', '203.0.113.9')
    assert.equal(r.limited, false)
  }
  const blocked = await checkRateLimit(kv, 'create', '203.0.113.9')
  assert.equal(blocked.limited, true)
  assert.equal(blocked.retryAfter, 120)

  const otherIp = await checkRateLimit(kv, 'create', '203.0.113.10')
  assert.equal(otherIp.limited, false)
})

// ── 3. worker/src/9ai Gateway & Public Stub Tests ───────────────────────────────

console.log('\n\x1b[1m3. 9ai Dedicated Module (`worker/src/9ai`) & Public Stub Tests\x1b[0m')

await test('9ai endpoints enforce auth, return 404 when unauthorized, and 503 when unconfigured', async () => {
  const env = makeEnv({
    NINEAI_AUTH_TOKEN: 'secret-9ai-tok',
    NINEAI_ROUTER_KEY: 'router-key-xyz',
    ROUTER_URL: 'https://router.example.com',
  })

  // Index always 404, and all 9ai endpoints fail closed with 404 when NINEAI_AUTH_TOKEN is unset
  assert.equal((await callApp('/9ai', env)).status, 404)
  assert.equal((await callApp('/9ai/health', makeEnv())).status, 404)
  assert.equal((await callApp('/9ai/any', makeEnv())).status, 404)
  assert.equal((await callApp('/9ai/ask', makeEnv(), { method: 'POST', body: 'hi' })).status, 404)

  // Health requires Bearer token
  assert.equal((await callApp('/9ai/health', env)).status, 404)
  assert.equal((await callApp('/api/9ai/health', env, { headers: { Authorization: 'Bearer wrong' } })).status, 404)

  const healthOk = await callApp('/api/9ai/health', env, {
    headers: { Authorization: 'Bearer secret-9ai-tok' },
  })
  assert.equal(healthOk.status, 200)
  const healthJson = await healthOk.json()
  assert.equal(healthJson.ok, true)
  assert.equal(healthJson.service, '9ai')

  // Unconfigured health returns ok: false
  const envUnconf = makeEnv({ NINEAI_AUTH_TOKEN: 'secret-9ai-tok', ROUTER_URL: '' })
  const unconfRes = await callApp('/9ai/health', envUnconf, {
    headers: { Authorization: 'Bearer secret-9ai-tok' },
  })
  assert.equal(unconfRes.status, 200)
  assert.equal((await unconfRes.json()).ok, false)

  // Installer validates token & renders shell script
  assert.equal((await callApp('/9ai/wrong-tok', env)).status, 404)
  const installRes = await callApp('/9ai/secret-9ai-tok', env)
  assert.equal(installRes.status, 200)
  const script = await installRes.text()
  assert.ok(script.includes('TOKEN='))
  assert.ok(script.includes('secret-9ai-tok'))
  assert.equal((await callApp('/9ai/secret-9ai-tok', envUnconf)).status, 503)
})

await test('9ai ask validates payload, handles upstream chat completions & errors cleanly', async () => {
  const env = makeEnv({
    NINEAI_AUTH_TOKEN: 'secret-9ai-tok',
    NINEAI_ROUTER_KEY: 'router-key-xyz',
    ROUTER_URL: 'https://router.example.com/v1',
  })

  // Missing auth -> 404
  const noAuth = await callApp('/9ai/ask', env, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: 'hello',
  })
  assert.equal(noAuth.status, 404)

  // Empty prompt -> 400
  const emptyAsk = await callApp('/9ai/ask', env, {
    method: 'POST',
    headers: { Authorization: 'Bearer secret-9ai-tok', 'Content-Type': 'text/plain' },
    body: '   ',
  })
  assert.equal(emptyAsk.status, 400)

  // Invalid JSON -> 400
  const badJsonAsk = await callApp('/api/9ai/ask', env, {
    method: 'POST',
    headers: { Authorization: 'Bearer secret-9ai-tok', 'Content-Type': 'application/json' },
    body: '{bad',
  })
  assert.equal(badJsonAsk.status, 400)

  // Oversize prompt -> 413
  const hugeAsk = await callApp('/api/9ai/ask', env, {
    method: 'POST',
    headers: { 'x-nineai-token': 'secret-9ai-tok', 'Content-Type': 'text/plain' },
    body: 'x'.repeat(100_005),
  })
  assert.equal(hugeAsk.status, 413)

  const realFetch = globalThis.fetch
  try {
    // Success completion
    let sentUrl = ''
    let sentModel = ''
    globalThis.fetch = async (url, init) => {
      sentUrl = String(url)
      sentModel = JSON.parse(init.body).model
      return new Response(JSON.stringify({ choices: [{ message: { content: '42' } }] }), { status: 200 })
    }
    const okAsk = await callApp('/api/9ai/ask', env, {
      method: 'POST',
      headers: { Authorization: 'Bearer secret-9ai-tok', 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'meaning of life', model: 'custom-model' }),
    })
    assert.equal(okAsk.status, 200)
    assert.equal(await okAsk.text(), '42')
    assert.equal(sentUrl, 'https://router.example.com/v1/chat/completions')
    assert.equal(sentModel, 'custom-model')

    // Upstream 500 -> 502
    globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: 'overloaded' } }), { status: 500 })
    const upErr = await callApp('/9ai/ask', env, {
      method: 'POST',
      headers: { Authorization: 'Bearer secret-9ai-tok' },
      body: 'hi',
    })
    assert.equal(upErr.status, 502)
    assert.ok((await upErr.text()).includes('overloaded'))
  } finally {
    globalThis.fetch = realFetch
  }
})

await test('worker/src/9ai/handler.stub.ts returns 404 on every stub handler', async () => {
  const fakeC = { text: (body, status = 200) => new Response(body, { status }) }
  for (const fn of [
    stubNineAi.handleNineAiIndex,
    stubNineAi.handleNineAiInstall,
    stubNineAi.handleNineAiAsk,
    stubNineAi.handleNineAiHealth,
  ]) {
    const res = await fn(fakeC)
    assert.equal(res.status, 404)
  }
})

// ── 4. Clip Beam ICE/TURN/IPv6 & Big Upload Route Guards ────────────────────────

console.log('\n\x1b[1m4. Clip Beam ICE/TURN, WebSocket Guards & Big Upload Validation\x1b[0m')

await test('GET /api/beam/ice returns STUN + TURN when Metered configured and falls back cleanly on upstream outage', async () => {
  const realFetch = globalThis.fetch
  try {
    // 1. Metered configured & healthy
    const envMetered = makeEnv({ METERED_APP: 'clip-beam', METERED_API_KEY: 'mkey' })
    globalThis.fetch = async (url) => {
      assert.equal(String(url), 'https://clip-beam.metered.live/api/v1/turn/credentials?apiKey=mkey')
      return new Response(JSON.stringify([
        { urls: 'stun:stun.relay.metered.ca:80' },
        { urls: 'turn:global.relay.metered.ca:80', username: 'u1', credential: 'p1' },
        { urls: 'turns:global.relay.metered.ca:443?transport=tcp', username: 'u1', credential: 'p1' },
      ]), { status: 200 })
    }
    const ok = await callApp('/api/beam/ice', envMetered)
    assert.equal(ok.status, 200)
    const okJson = await ok.json()
    assert.equal(okJson.turn, true)
    assert.ok(okJson.iceServers.some((s) => String(s.urls).startsWith('turn:')))
    assert.ok(okJson.iceServers.some((s) => String(s.urls).startsWith('turns:')))

    // 2. Metered returns empty array -> graceful STUN fallback with turn: false
    globalThis.fetch = async () => new Response('[]', { status: 200 })
    const fallback = await callApp('/api/beam/ice', envMetered)
    assert.equal(fallback.status, 200)
    const fbJson = await fallback.json()
    assert.equal(fbJson.turn, false)
    assert.ok(fbJson.iceServers.length >= 2)

    // 3. No TURN creds configured -> 200 STUN-only with turn: false
    const noTurn = await callApp('/api/beam/ice', makeEnv())
    assert.equal(noTurn.status, 200)
    assert.equal((await noTurn.json()).turn, false)
  } finally {
    globalThis.fetch = realFetch
  }
})

await test('Beam WebSocket endpoints reject bad PINs, bad roles, and non-WebSocket HTTP requests', async () => {
  const env = makeEnv()
  assert.equal((await callApp('/api/beam/ws?pin=abc', env, { headers: { Upgrade: 'websocket' } })).status, 400)
  assert.equal((await callApp('/api/beam/ws?pin=123456', env)).status, 426)
  assert.equal((await callApp('/api/beam/lobby/ws?role=hacker', env, { headers: { Upgrade: 'websocket' } })).status, 400)
  assert.equal((await callApp('/api/beam/lobby/ws?role=sender', env)).status, 426)

  // IPv6 :: expansion keeps same /64 household in the same nearby lobby room
  const a = lobbyGroupForIp('2401:4900:1c2a:7812::10')
  const b = lobbyGroupForIp('2401:4900:1c2a:7812:0:12ff:fe34:5678')
  const c = lobbyGroupForIp('2401:4900:1c2a:9999::1')
  assert.equal(a, b)
  assert.notEqual(a, c)
  assert.equal(meteredHost('clip-beam'), 'clip-beam.metered.live')
  assert.equal(extractTurnRelays([{ urls: 'stun:x' }]).length, 0)
})

await test('Big upload start endpoint validates configuration and bounds', async () => {
  const envNoB2 = makeEnv()
  const r503 = await callApp('/api/big/start', envNoB2, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ files: [{ name: 'a.bin', size: 1024 }] }),
  })
  assert.equal(r503.status, 503)

  const envB2 = makeEnv({
    B2_KEY_ID: 'id',
    B2_APP_KEY: 'key',
    B2_BUCKET: 'b',
    B2_REGION: 'us-east-005',
    B2_S3_ENDPOINT: 'https://s3.us-east-005.backblazeb2.com',
  })
  const rEmpty = await callApp('/api/big/start', envB2, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ files: [] }),
  })
  assert.equal(rEmpty.status, 400)

  const rTooBig = await callApp('/api/big/start', envB2, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ files: [{ name: 'huge.iso', size: 200 * 1024 * 1024 * 1024 }] }),
  })
  assert.equal(rTooBig.status, 400)
})

// ── 5. Codebase Organization, SEO Data & Frontend Safeguard Regression Checks ────

console.log('\n\x1b[1m5. Codebase Organization, SEO Config & WebRTC Safeguards\x1b[0m')

await test('9ai module is cleanly isolated under worker/src/9ai/ and legacy paths are removed', async () => {
  for (const rel of [
    'worker/src/9ai/index.ts',
    'worker/src/9ai/handler.stub.ts',
    'worker/src/9ai/handler.ts',
    'worker/src/9ai/README.md',
  ]) {
    assert.ok(fs.existsSync(path.resolve(rel)), `Expected ${rel} to exist`)
  }
  assert.equal(fs.existsSync(path.resolve('worker/src/handlers/nineAi.ts')), false, 'legacy handlers/nineAi.ts must not exist')
  assert.equal(fs.existsSync(path.resolve('worker/src/handlers/nineAi.stub.ts')), false, 'legacy handlers/nineAi.stub.ts must not exist')

  const gitignore = fs.readFileSync(path.resolve('.gitignore'), 'utf8')
  for (const priv of ['worker/src/9ai/handler.ts', 'worker/src/handlers/admin.ts', 'frontend/src/pages/AdminPage.tsx']) {
    assert.ok(gitignore.includes(priv), `${priv} must remain gitignored`)
  }
})

await test('SEO JSON registries have unique slugs, valid meta lengths, and public files are consistent', async () => {
  const alts = JSON.parse(fs.readFileSync(path.resolve('frontend/src/lib/alternatives.json'), 'utf8'))
  const guides = JSON.parse(fs.readFileSync(path.resolve('frontend/src/lib/guides.json'), 'utf8'))
  const locales = JSON.parse(fs.readFileSync(path.resolve('frontend/src/lib/locales.json'), 'utf8'))

  const altEntries = Object.entries(alts)
  assert.ok(altEntries.length >= 10, 'expected alternatives map entries')
  const altPaths = new Set(altEntries.map(([, v]) => v.path))
  assert.equal(altPaths.size, altEntries.length, 'alternative paths must be unique')
  for (const [k, a] of altEntries) {
    assert.ok(a.seoTitle && a.description && a.description.length <= 165, `bad meta on alternative ${k}`)
  }

  const guideSlugs = new Set(guides.map((g) => g.slug))
  assert.equal(guideSlugs.size, guides.length, 'guide slugs must be unique')
  for (const g of guides) {
    assert.ok(g.title && g.description && g.description.length <= 165, `bad meta on guide ${g.slug}`)
  }

  const locCodes = new Set(locales.map((l) => l.lang))
  assert.equal(locCodes.size, locales.length, 'locale lang codes must be unique')
  for (const l of locales) {
    assert.ok(l.title && l.description && l.description.length <= 165, `bad meta on locale ${l.lang}`)
  }

  const redirects = fs.readFileSync(path.resolve('frontend/public/_redirects'), 'utf8').trim().split(/\r?\n/)
  const spaFallbackIdx = redirects.findIndex((l) => l.startsWith('/* '))
  const apiIdx = redirects.findIndex((l) => l.startsWith('/api/* '))
  assert.ok(apiIdx !== -1 && spaFallbackIdx !== -1 && apiIdx < spaFallbackIdx, '/api/* must precede SPA catch-all in _redirects')
})

await test('Frontend WebRTC & Beam stability guards remain intact', async () => {
  const usePeerSrc = fs.readFileSync(path.resolve('frontend/src/lib/useWebRtcPeer.ts'), 'utf8')
  assert.ok(usePeerSrc.includes('pendingCandidatesRef'), 'LivePad peer hook must queue early ICE candidates')
  assert.ok(usePeerSrc.includes('drainCandidates'), 'LivePad peer hook must drain queued ICE candidates')

  const beamPageSrc = fs.readFileSync(path.resolve('frontend/src/beam/BeamPage.tsx'), 'utf8')
  assert.ok(beamPageSrc.includes('joinedPinRef'), 'BeamPage must track joinedPinRef to avoid duplicate ?pin joins')
  assert.ok(!beamPageSrc.includes("state.kind !== 'done'"), 'BeamPage must allow top chip in error/ended state')
})

await test('PWA Web Share Target manifest, icons, pass-through Service Worker, and _headers are valid', async () => {
  const manifest = JSON.parse(fs.readFileSync(path.resolve('frontend/public/manifest.json'), 'utf8'))
  assert.equal(manifest.share_target?.action, '/share-target')
  assert.equal(manifest.share_target?.method, 'POST')
  assert.equal(manifest.share_target?.enctype, 'multipart/form-data')
  assert.ok(Array.isArray(manifest.share_target?.params?.files) && manifest.share_target.params.files[0]?.name === 'files')
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 2)
  for (const icon of manifest.icons) {
    assert.ok(fs.existsSync(path.resolve('frontend/public', icon.src.replace(/^\//, ''))), `manifest icon missing: ${icon.src}`)
  }

  const swSrc = fs.readFileSync(path.resolve('frontend/public/sw.js'), 'utf8')
  assert.ok(swSrc.includes("event.request.method !== 'POST'"), 'SW must pass through non-POST traffic')
  assert.ok(swSrc.includes("pathname !== '/share-target'"), 'SW must only intercept /share-target')
  assert.ok(swSrc.includes("Response.redirect('/?shared=1', 303)"), 'SW must redirect shared POST to /?shared=1')
  assert.ok(swSrc.includes("Response.redirect('/?shared=err', 303)"), 'SW must redirect share errors cleanly')

  const headersSrc = fs.readFileSync(path.resolve('frontend/public/_headers'), 'utf8')
  assert.ok(headersSrc.includes('/sw.js') && headersSrc.includes('no-cache'), '_headers must disable caching for /sw.js')

  const appSrc = fs.readFileSync(path.resolve('frontend/src/App.tsx'), 'utf8')
  assert.ok(appSrc.includes('path="/share-target"'), 'App router must define fallback /share-target route')

  const indexHtml = fs.readFileSync(path.resolve('frontend/index.html'), 'utf8')
  assert.ok(indexHtml.includes('<div id="boot" aria-hidden="true"><div><svg '), 'boot splash must render inline Clip SVG logo')
  assert.ok(!indexHtml.includes('<b>Clip</b>'), 'boot splash must not fall back to plain text Clip')
})

console.log(`\n  ${passed} passed, ${failed} failed\n`)
process.exit(failed ? 1 : 0)
