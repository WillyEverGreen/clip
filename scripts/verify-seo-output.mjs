import fs from 'node:fs'
import path from 'node:path'

const distDir = path.resolve('frontend/dist')
const sitemapPath = path.join(distDir, 'sitemap.xml')
const sitemapXml = fs.readFileSync(sitemapPath, 'utf8')
const locs = Array.from(sitemapXml.matchAll(/<loc>(.*?)<\/loc>/g), (m) => m[1])

if (locs.length < 30) {
  console.error(`Expected at least 30 sitemap URLs, found ${locs.length}`)
  process.exit(1)
}

let allPassed = true

for (const loc of locs) {
  const pathname = new URL(loc).pathname.replace(/^\/+|\/+$/g, '')
  const file = pathname === '' ? path.join(distDir, 'index.html') : path.join(distDir, `${pathname}.html`)

  if (!fs.existsSync(file)) {
    console.error(`MISSING HTML FILE for ${loc}: expected ${file}`)
    allPassed = false
    continue
  }

  const content = fs.readFileSync(file, 'utf8')
  const titleMatch = content.match(/<title>(.*?)<\/title>/)
  const title = titleMatch ? titleMatch[1] : ''
  const descMatch = content.match(/<meta name="description" content="(.*?)"/)
  const desc = descMatch ? descMatch[1] : ''
  const canonMatch = content.match(/<link rel="canonical" href="(.*?)"/)
  const canon = canonMatch ? canonMatch[1] : ''
  const h1Match = content.match(/<h1[^>]*>([\s\S]*?)<\/h1>/)
  const h1 = h1Match ? h1Match[1].replace(/<[^>]+>/g, '').trim() : ''

  const ldBlocks = Array.from(content.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g), (m) => m[1])
  for (const raw of ldBlocks) {
    try {
      JSON.parse(raw)
    } catch (e) {
      console.error(`INVALID JSON-LD in ${file}: ${e.message}`)
      allPassed = false
    }
  }

  if (canon !== loc || !title || !desc || !h1 || desc.length > 165) {
    console.error(`FAILED criteria on ${file}: canon=${canon}, title=${title}, descLen=${desc.length}, h1=${h1}`)
    allPassed = false
  }
}

console.log(`Verified ${locs.length} sitemap URLs and pre-rendered HTML files.`)
if (allPassed) {
  console.log('\nVERDICT: PASS')
} else {
  console.error('\nVERDICT: FAIL')
  process.exit(1)
}
