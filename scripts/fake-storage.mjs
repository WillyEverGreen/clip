/**
 * A small stand-in for the Backblaze B2 bucket, so the large-file suite runs without keys, network or allowance.
 * Implements only what the worker and pages use. It checks that requests are signed, not that signatures are right
 * (test-big.mjs checks signing against AWS's published example).
 *
 *   node scripts/fake-storage.mjs            (PORT=9010)
 *   cd worker && npx wrangler dev --local --port 8799 --test-scheduled --var SWEEP_CLOCK_SKEW_MS:10800000 \
 *     --var B2_S3_ENDPOINT:http://127.0.0.1:9010 --var B2_KEY_ID:fake --var B2_APP_KEY:fake
 *   node scripts/e2e-big.mjs
 */
import http from 'node:http'
import { createHash, randomUUID } from 'node:crypto'

const objects = new Map() // key -> { data, versionId }
const uploads = new Map() // uploadId -> { key, parts: Map }
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;')
const unesc = (s) => s.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x')
  const q = url.searchParams
  const key = decodeURIComponent(url.pathname.split('/').slice(2).join('/'))
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,PUT,HEAD', 'Access-Control-Allow-Headers': '*', 'Access-Control-Expose-Headers': 'ETag' }
  const reply = (status, body = '', headers = {}) => { res.writeHead(status, { ...cors, ...headers }); res.end(req.method === 'HEAD' ? undefined : body) }
  if (req.method === 'OPTIONS') return reply(204)
  const chunks = []
  for await (const c of req) chunks.push(c)
  const body = Buffer.concat(chunks)
  const etag = () => `"${createHash('md5').update(body).digest('hex')}"`
  if (!q.has('X-Amz-Signature') && !/^AWS4-HMAC-SHA256 /.test(req.headers.authorization ?? '')) return reply(403, '<Error><Code>AccessDenied</Code></Error>')

  if (req.method === 'POST' && q.has('uploads')) {
    const id = randomUUID()
    uploads.set(id, { key, parts: new Map() })
    return reply(200, `<R><UploadId>${id}</UploadId></R>`)
  }
  if (req.method === 'POST' && q.has('delete')) {
    if (req.headers['content-md5'] !== createHash('md5').update(body).digest('base64')) return reply(400, '<Error><Code>InvalidDigest</Code></Error>')
    for (const m of body.toString().matchAll(/<Key>([^<]*)<\/Key><VersionId>([^<]*)</g)) if (objects.get(unesc(m[1]))?.versionId === m[2]) objects.delete(unesc(m[1]))
    return reply(200, '<DeleteResult/>')
  }
  const up = uploads.get(q.get('uploadId'))
  if (q.has('uploadId')) {
    if (!up || up.key !== key) return reply(404, '<Error><Code>NoSuchUpload</Code></Error>')
    if (req.method === 'PUT') { up.parts.set(Number(q.get('partNumber')), { data: body, etag: etag() }); return reply(200, '', { ETag: etag() }) }
    if (req.method === 'POST') {
      const wanted = [...body.toString().matchAll(/<PartNumber>(\d+)<\/PartNumber><ETag>([^<]*)</g)]
      if (!wanted.every((m) => up.parts.get(Number(m[1]))?.etag === unesc(m[2]))) return reply(400, '<Error><Code>InvalidPart</Code></Error>')
      objects.set(key, { data: Buffer.concat(wanted.map((m) => up.parts.get(Number(m[1])).data)), versionId: randomUUID() })
    }
    uploads.delete(q.get('uploadId'))
    return reply(200, '<Ok/>')
  }
  if (req.method === 'PUT') { objects.set(key, { data: body, versionId: randomUUID() }); return reply(200, '', { ETag: etag() }) }
  if (q.has('versions')) {
    const found = [...objects].filter(([k]) => k.startsWith(q.get('prefix') ?? ''))
    return reply(200, `<L><IsTruncated>false</IsTruncated>${found.map(([k, o]) => `<Version><Key>${esc(k)}</Key><VersionId>${o.versionId}</VersionId><IsLatest>true</IsLatest><Size>${o.data.length}</Size></Version>`).join('')}</L>`)
  }
  const o = objects.get(key)
  if (!o) return reply(404, '<Error><Code>NoSuchKey</Code></Error>')
  const headers = { 'Content-Type': q.get('response-content-type') ?? 'application/octet-stream' }
  if (q.has('response-content-disposition')) headers['Content-Disposition'] = q.get('response-content-disposition')
  const r = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '')
  return r ? reply(206, o.data.subarray(Number(r[1]), Number(r[2]) + 1), headers) : reply(200, o.data, headers)
}).listen(Number(process.env.PORT) || 9010, '127.0.0.1', () => console.log('fake storage ready'))
