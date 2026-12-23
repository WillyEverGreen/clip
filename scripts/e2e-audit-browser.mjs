/**
 * Real-Chrome checks for bugs found in the December 2026 audit. Needs the site and worker running (see docs/TESTING.md):
 *   node scripts/e2e-audit-browser.mjs        env: UI (default http://localhost:5199), CHROME, ONLY=<part of a name>
 */
import { chromium } from 'playwright-core'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const UI = process.env.UI || 'http://localhost:5199'
const browser = await chromium.launch({ executablePath: process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true })
let ipCounter = Math.floor(Math.random() * 1e6)
const rand = () => Math.random().toString(36).slice(2, 9)
const PDF = Buffer.from('%PDF-1.1\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 99 99]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF')

let passed = 0
let failed = 0
let running = 0
/** Each check gets its own browser context and its own client IP, so they can run side by side (three at a time). */
async function test(name, fn) {
  if (process.env.ONLY && !name.toLowerCase().includes(process.env.ONLY.toLowerCase())) return
  while (running >= 3) await new Promise((r) => setTimeout(r, 50)) // more pages than this at once and slow machines time out
  running++
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } })
  ipCounter++
  const ip = `10.9.${(ipCounter >> 8) & 255}.${ipCounter & 255}`
  // Only calls to the worker: "/src/lib/api.ts" and friends are the page's own code
  await ctx.route((url) => /^\/(api|f|r|z)\//.test(url.pathname), (route) => route.continue({ headers: { ...route.request().headers(), 'CF-Connecting-IP': ip } }))
  const page = await ctx.newPage()
  page.setDefaultTimeout(12_000)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  const api = async (method, path, fields) => {
    const res = await ctx.request.fetch(UI + path, { method, headers: { 'CF-Connecting-IP': ip }, ...fields })
    assert.ok(res.ok(), `${method} ${path}: ${res.status()} ${await res.text()}`)
    return res.json()
  }
  try {
    await fn({ page, ctx, api })
    assert.deepEqual(errors, [], 'uncaught page errors')
    passed++
    console.log(`  \x1b[32m✓\x1b[0m ${name}`)
  } catch (err) {
    failed++
    console.error(`  \x1b[31m✗\x1b[0m ${name}\n    ${String(err?.message || err).split('\n').slice(0, 6).join('\n    ')}`)
  } finally {
    await ctx.close()
    running--
  }
}
const clip = (api, fields) => api('POST', '/api/entry', { multipart: { editCode: 'code1234', ...fields } })

console.log('\n\x1b[1mAudit checks in Chrome\x1b[0m')
await Promise.all([
  test('a 300 KB text can be password-locked in the page and opened again', async ({ page, ctx }) => {
    const slug = `ab-${rand()}`
    const text = `first line ${slug}\n` + 'lorem ipsum '.repeat(25_000)
    await page.goto(UI)
    await page.getByPlaceholder(/Paste your text/).fill(text)
    await page.getByPlaceholder('your-custom-slug').fill(slug)
    await page.locator('input[type=checkbox]').last().check({ force: true })
    await page.getByPlaceholder('View password...').fill('pw1234')
    await page.getByPlaceholder('Secret edit code').fill('code1234')
    await page.getByRole('button', { name: /Create (Clip|Link)/ }).click()
    await page.waitForURL(`**/${slug}`)
    const viewer = await ctx.newPage()
    await viewer.goto(`${UI}/${slug}`)
    await viewer.getByPlaceholder('Enter password…').fill('pw1234')
    await viewer.getByRole('button', { name: 'Unlock' }).click()
    await viewer.getByText(`first line ${slug}`).waitFor()
  }),

  test('a PDF previews on a clip page', async ({ page, api }) => {
    const { slug } = await clip(api, { files: { name: 'doc.pdf', mimeType: 'application/pdf', buffer: PDF } })
    await page.goto(`${UI}/${slug}`)
    await page.getByRole('button', { name: 'Preview' }).first().click()
    await page.locator('iframe[src^="blob:"]').waitFor()
  }),

  test('a PDF somebody else added previews in a public Live Pad', async ({ page, api }) => {
    const slug = `ab-${rand()}`
    await api('POST', `/api/live/${slug}/upload`, { multipart: { file: { name: 'doc.pdf', mimeType: 'application/pdf', buffer: PDF } } })
    await page.goto(`${UI}/live/${slug}`)
    await page.getByText('doc.pdf').first().click()
    await page.locator('iframe[src^="blob:"]').waitFor()
  }),

  test('code blocks show code exactly, and a language label cannot inject markup', async ({ page, api }) => {
    const json = '[\n  "a-b=c",\n  "x+y"\n]'
    const { slug } = await clip(api, { content: '```json\n' + json + '\n```\n\nmath \\(x^2\\)\n\n```<b/id=injected/style=position:fixed>\nhi\n```\n' })
    await page.goto(`${UI}/${slug}`)
    await page.locator('.markdown-body .katex').first().waitFor()
    assert.equal((await page.locator('.markdown-body pre code').first().textContent()).trim(), json)
    assert.equal(await page.locator('.markdown-body [style*="fixed"]').count(), 0)
    assert.equal(await page.locator('.code-block-lang b').count(), 0)
  }),

  test('too many edit-code tries says so instead of "incorrect"', async ({ page, api }) => {
    const { slug } = await clip(api, { content: 'x' })
    await page.goto(`${UI}/${slug}/edit`)
    await page.getByPlaceholder('Your secret edit code').fill('wrong9999')
    const verify = page.getByRole('button', { name: 'Verify' })
    await verify.click()
    await page.getByText('Incorrect edit code').waitFor()
    for (let i = 0; i < 20; i++) await page.context().request.post(`${UI}/api/entry/${slug}/verify`, { data: { editCode: 'nope' }, headers: { 'CF-Connecting-IP': `10.9.${(ipCounter >> 8) & 255}.${ipCounter & 255}` } })
    await page.route('**/verify', (route) => route.fulfill({ status: 429, contentType: 'application/json', body: '{"error":"rate_limited"}' }))
    await verify.click()
    await page.getByText('Too many tries').waitFor()
    await page.unroute('**/verify')
    await page.route('**/verify', (route) => route.abort())
    await verify.click()
    await page.getByText('Could not check the edit code').waitFor()
    await verify.waitFor({ state: 'visible' })
  }),

  test('moving from one Live Pad to another never mixes their text', async ({ page, api }) => {
    const [a, b] = [`ab-${rand()}`, `ab-${rand()}`]
    await api('POST', `/api/live/${a}/seed`, { data: { text: 'text of room A' } })
    await api('POST', `/api/live/${b}/seed`, { data: { text: 'text of room B' } })
    const pad = page.locator('textarea').first()
    const shows = (text) => page.waitForFunction((t) => document.querySelector('textarea')?.value === t, text)
    await page.goto(`${UI}/live/${a}`)
    await shows('text of room A')
    await page.evaluate((to) => { history.pushState({}, '', to); dispatchEvent(new PopStateEvent('popstate')) }, `/live/${b}`)
    await shows('text of room B')
    await page.waitForTimeout(2500) // longer than the old room's reconnect delay
    await pad.press('End')
    await pad.pressSequentially('!')
    await page.waitForTimeout(800)
    assert.equal((await api('GET', `/api/live/${a}`)).text, 'text of room A')
    assert.equal((await api('GET', `/api/live/${b}`)).text, 'text of room B!')
  }),

  test('changing a pad password keeps everyone who knows it working, and every file readable', async ({ page, ctx, api }) => {
    const slug = `ab-${rand()}`
    const sent = []
    page.on('request', (r) => { if (/room1234|room5678/.test(r.url() + (r.postData() ?? '') + JSON.stringify(r.headers()))) sent.push(r.url()) })
    await api('POST', `/api/live/${slug}/seed`, { data: { text: 'start' } })
    await api('POST', `/api/live/${slug}/upload`, { multipart: { file: { name: 'plan.txt', mimeType: 'text/plain', buffer: Buffer.from('the plan') } } })
    await page.goto(`${UI}/live/${slug}`)
    await page.getByText('plan.txt').first().waitFor()
    const setPassword = async (label, password) => {
      await page.getByRole('button', { name: /Public|Protected/ }).first().click()
      await page.getByPlaceholder(/min 4 chars/).first().fill(password)
      await page.getByRole('button', { name: label, exact: true }).click()
      await page.getByPlaceholder(/min 4 chars/).first().waitFor({ state: 'hidden' })
    }
    const typeAndCheck = async (letter, password) => {
      await page.locator('textarea').first().press('Control+End')
      await page.locator('textarea').first().pressSequentially(letter)
      const viewer = await (await browser.newContext()).newPage()
      await viewer.goto(`${UI}/live/${slug}`)
      if (password) {
        await viewer.getByPlaceholder(/password/i).first().fill(password)
        await viewer.keyboard.press('Enter')
      }
      await viewer.waitForFunction((l) => document.querySelector('textarea')?.value.endsWith(l), letter)
      const [download] = await Promise.all([viewer.waitForEvent('download'), viewer.getByTitle(/Download all room files/).click()])
      const { unzipSync, strFromU8 } = createRequire(new URL('../frontend/package.json', import.meta.url))('fflate')
      const zip = unzipSync(new Uint8Array(readFileSync(await download.path())))
      assert.equal(strFromU8(zip['plan.txt'] ?? new Uint8Array()), 'the plan', `zip with password ${password}`)
      await viewer.context().close()
    }
    await setPassword('Set Password', 'room1234')
    await typeAndCheck('A', 'room1234')
    await setPassword('Change', 'room5678')
    await typeAndCheck('B', 'room5678')
    assert.deepEqual(sent, [], 'the password itself must never be sent')
  }),

  test('Beam: a sender cannot write more to disk than the file it offered', async ({ page }) => {
    await page.goto(`${UI}/about`)
    const out = await page.evaluate(async () => {
      const { BeamReceiver } = await import('/src/beam/beamReceiver.ts')
      let state
      const r = new BeamReceiver((s) => { state = s })
      const wrote = []
      let discarded = 0
      const writer = { kind: 'disk', write: async (b) => { wrote.push(b.size) }, discard: async () => { discarded++ }, abort: async () => {}, close: async () => {} }
      const start = () => { r.x = { f: 0, name: 'a.bin', size: 10, type: '', rk: 'k', writer, hasher: { update() {} }, received: 0, written: 0, batch: [], batchBytes: 0, chain: Promise.resolve(), gen: 0, lastCheckpoint: 0, token: null, savedHasher: null, speed: null, savedName: 'a.bin', saveKind: 'disk', started: true } }
      start()
      r.onChunk(new Uint8Array(10))
      const exactKept = r.x !== null
      start()
      r.onChunk(new Uint8Array(6))
      r.onChunk(new Uint8Array(5))
      r.onChunk(new Uint8Array(1e6))
      return { exactKept, stopped: r.x === null, discarded, wrote: wrote.length, error: state.history.at(-1)?.error }
    })
    assert.deepEqual({ ...out, error: !!out.error }, { exactKept: true, stopped: true, discarded: 1, wrote: 0, error: true })
  }),

  test('saving a pad refuses to lose a file it cannot read', async ({ page, api }) => {
    const slug = `ab-${rand()}`
    await api('POST', `/api/live/${slug}/seed`, { data: { text: 'notes' } })
    await api('POST', `/api/live/${slug}/upload`, { multipart: { file: { name: 'keep.txt', mimeType: 'text/plain', buffer: Buffer.from('x') } } })
    await page.goto(`${UI}/live/${slug}`)
    await page.getByText('keep.txt').first().waitFor()
    await page.route('**/file/live_*', (route) => route.abort())
    await page.keyboard.press('Control+s')
    await page.locator('form button[type=submit]').last().click()
    await page.getByText(/Could not read "keep\.txt"/).waitFor()
    const res = await page.context().request.get(`${UI}/api/entry/${slug}`, { headers: { Accept: 'application/json' } })
    assert.equal(res.status(), 404, 'nothing may be saved without the file')
  }),
])
await browser.close()
console.log(`\n  ${passed} passed, ${failed} failed\n`)
process.exit(failed ? 1 : 0)
