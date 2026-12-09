import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const distDir = path.resolve(__dirname, '../frontend/dist')
const publicDir = path.resolve(__dirname, '../frontend/public')
const templatePath = path.join(distDir, 'index.html')

if (!fs.existsSync(templatePath)) {
  console.error(`[SEO Generator] Error: ${templatePath} not found. Run vite build first.`)
  process.exit(1)
}

const template = fs.readFileSync(templatePath, 'utf8').replace(
  /<link rel="stylesheet" crossorigin href="(\/assets\/[^"]+\.css)">/,
  `<link rel="stylesheet" crossorigin href="$1" media="print" onload="this.media='all'">\n    <noscript><link rel="stylesheet" href="$1"></noscript>`,
)

const assetsDir = path.join(distDir, 'assets')
const chunkHref = (prefix) => {
  const file = fs.readdirSync(assetsDir).find((f) => f.startsWith(`${prefix}-`) && f.endsWith('.js'))
  return file ? `/assets/${file}` : null
}
const withPreload = (html, prefix) => {
  const href = chunkHref(prefix)
  if (!href || html.includes(`href="${href}"`)) return html
  return html.replace('</head>', `<link rel="modulepreload" crossorigin href="${href}">\n  </head>`)
}

const homeHtml = withPreload(template, 'CreatePage')
fs.writeFileSync(templatePath, homeHtml, 'utf8')

const faq = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../frontend/src/lib/faq.json'), 'utf8'))
const alternatives = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../frontend/src/lib/alternatives.json'), 'utf8'))
const guides = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../frontend/src/lib/guides.json'), 'utf8'))
const locales = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../frontend/src/lib/locales.json'), 'utf8'))

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const ldScript = (obj) => `<script type="application/ld+json">${JSON.stringify(obj)}</script>`
const stripPageLd = (html) =>
  html.replace(/<script type="application\/ld\+json">[^]*?<\/script>\s*/g, (m) =>
    /"@type":\s*"(?:WebApplication|FAQPage)"/.test(m) ? '' : m,
  )
const stripHreflang = (html) => html.replace(/\s*<link rel="alternate" hreflang="[^"]+" href="[^"]+" \/>/g, '')

const navLinks = `
        <nav style="display:flex;gap:1rem;flex-wrap:wrap;margin:1.5rem 0">
          <a href="/" style="color:#38bdf8;text-decoration:none">Create Share</a>
          <a href="/beam" style="color:#38bdf8;text-decoration:none">Clip Beam</a>
          <a href="/live" style="color:#38bdf8;text-decoration:none">Live Pad</a>
          <a href="/guides" style="color:#38bdf8;text-decoration:none">Guides</a>
          <a href="/alternatives" style="color:#38bdf8;text-decoration:none">Compare</a>
          <a href="/about" style="color:#38bdf8;text-decoration:none">About Clip</a>
        </nav>`

const coreRoutes = [
  {
    path: 'about',
    canonical: 'https://clip.foo.ng/about',
    title: 'About Clip - Free File Sharing, Encrypted Pastebin & Features',
    description: 'Learn how Clip gives you instant file sharing with no account, optional browser-side encryption, a collaborative live pad, and peer-to-peer file transfer.',
    keywords: 'about clip, file sharing features, encrypted pastebin, zero-account upload, anonymous share, webrtc file transfer',
    chunk: 'AboutPage',
    changefreq: 'monthly',
    priority: '0.8',
    ld: () => [
      {
        '@context': 'https://schema.org',
        '@type': 'FAQPage',
        mainEntity: faq.map((f) => ({ '@type': 'Question', name: f.q, acceptedAnswer: { '@type': 'Answer', text: f.a } })),
      },
    ],
    fallbackHtml: `
      <header style="max-width:800px;margin:2rem auto;padding:0 1rem;font-family:system-ui,-apple-system,sans-serif;color:#e2e8f0;line-height:1.6">
        <h1>About Clip - Free File Sharing &amp; Text Sharing</h1>
        <p>Clip is a modern, privacy-first file and text sharing platform built on Cloudflare Workers and WebRTC. Share files and code with zero signups, zero tracking, and zero friction.</p>
        ${navLinks}
      </header>
      <main style="max-width:800px;margin:0 auto 2rem;padding:0 1rem;font-family:system-ui,-apple-system,sans-serif;color:#cbd5e1;line-height:1.6">
        <section>
          <h2>Platform Architecture &amp; Capabilities</h2>
          <ul>
            <li><strong>Zero Registration:</strong> Generate instant shareable links for texts, snippets, and files with zero account setup.</li>
            <li><strong>Optional Client-Side Encryption:</strong> Add a password and notes and files are encrypted in your browser with AES-GCM 256-bit before upload.</li>
            <li><strong>Peer-to-Peer Beam Transfer:</strong> WebRTC browser-to-browser streaming for large files, with nothing uploaded to a server.</li>
            <li><strong>Real-Time Collaborative Pad:</strong> Operational Transformation (OT) powered Live Pad enables simultaneous typing and file drops.</li>
          </ul>
        </section>
        <section>
          <h2>Questions</h2>
          ${faq.map((f) => `<details><summary><strong>${esc(f.q)}</strong></summary><p>${esc(f.a)}</p></details>`).join('\n          ')}
        </section>
      </main>`,
  },
  {
    path: 'live',
    canonical: 'https://clip.foo.ng/live',
    title: 'Live Pad - Real-Time Collaborative Notepad & File Sync | Clip',
    description: 'Instant collaborative notepad and live room. Type, edit markdown, and drop files with real-time WebSocket synchronization across all devices.',
    keywords: 'live pad, real-time notepad, collaborative markdown, instant sync, phone pair, live file drop, online collaborative editor',
    chunk: 'LivePage',
    changefreq: 'daily',
    priority: '0.9',
    fallbackHtml: `
      <header style="max-width:800px;margin:2rem auto;padding:0 1rem;font-family:system-ui,-apple-system,sans-serif;color:#e2e8f0;line-height:1.6">
        <h1>Live Pad - Real-Time Collaborative Notepad &amp; File Sync</h1>
        <p>Live Pad allows multiple users and devices to collaborate in real time. Type notes, format markdown, and drop files into a shared live room with instant sub-second synchronization.</p>
        ${navLinks}
      </header>
      <main style="max-width:800px;margin:0 auto 2rem;padding:0 1rem;font-family:system-ui,-apple-system,sans-serif;color:#cbd5e1;line-height:1.6">
        <section>
          <h2>Live Pad Highlights</h2>
          <ul>
            <li><strong>Conflict-Free Real-Time Sync:</strong> Powered by Cloudflare Durable Objects and Operational Transformation.</li>
            <li><strong>Phone Pair QR Code:</strong> Scan the on-screen QR code with your phone to sync text and photos between phone and computer.</li>
            <li><strong>Multi-File Live Staging:</strong> Drop files straight into the pad to share them instantly across active peers.</li>
            <li><strong>Markdown Preview:</strong> Live split preview with LaTeX math, syntax highlighting, and GFM tables.</li>
          </ul>
        </section>
      </main>`,
  },
  {
    path: 'beam',
    canonical: 'https://clip.foo.ng/beam',
    title: 'Clip Beam - Peer-to-Peer Browser File Transfer',
    description: 'Send large files straight from one browser to another over an encrypted peer-to-peer connection. Nothing is uploaded, no account needed. Free, with resume.',
    keywords: 'p2p file transfer, browser to browser file transfer, send large files free, webrtc file sharing, share files without upload, wetransfer alternative, snapdrop alternative, pairdrop alternative',
    chunk: 'BeamPage',
    changefreq: 'weekly',
    priority: '0.9',
    ld: () => [
      {
        '@context': 'https://schema.org',
        '@type': 'WebApplication',
        name: 'Clip Beam',
        url: 'https://clip.foo.ng/beam',
        applicationCategory: 'UtilitiesApplication',
        operatingSystem: 'Any modern browser',
        description: 'Send large files from one browser to another over an encrypted peer-to-peer WebRTC connection. Nothing is uploaded and no account is needed.',
        offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
        isPartOf: { '@type': 'WebSite', name: 'Clip', url: 'https://clip.foo.ng/' },
      },
      {
        '@context': 'https://schema.org',
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: 'Clip', item: 'https://clip.foo.ng/' },
          { '@type': 'ListItem', position: 2, name: 'Clip Beam', item: 'https://clip.foo.ng/beam' },
        ],
      },
    ],
    fallbackHtml: `
      <header style="max-width:800px;margin:2rem auto;padding:0 1rem;font-family:system-ui,-apple-system,sans-serif;color:#e2e8f0;line-height:1.6">
        <h1>Clip Beam - Peer-to-Peer Browser File Transfer</h1>
        <p>Send large files straight from your device to another browser over an encrypted direct WebRTC connection. Nothing is uploaded to a cloud server and no account is needed.</p>
        ${navLinks}
      </header>
      <main style="max-width:800px;margin:0 auto 2rem;padding:0 1rem;font-family:system-ui,-apple-system,sans-serif;color:#cbd5e1;line-height:1.6">
        <section>
          <h2>Why Use Clip Beam?</h2>
          <ul>
            <li><strong>Nothing uploaded:</strong> Data streams directly between sender and receiver browsers.</li>
            <li><strong>PIN, link or nearby radar:</strong> Pair with a 6-digit PIN, link, QR code, or local radar for up to 8 receivers.</li>
            <li><strong>Checked and resumable:</strong> Every file is verified with SHA-256 and resumes after dropped connections.</li>
            <li><strong>Multi-GB support:</strong> Chrome and Edge write straight to disk; Firefox and Safari handle up to ~2 GB.</li>
          </ul>
        </section>
      </main>`,
  },
  {
    path: 'alternatives',
    canonical: 'https://clip.foo.ng/alternatives',
    title: 'Clip Alternatives & Comparisons - Free File & Text Sharing',
    description: 'Compare Clip and Clip Beam against WeTransfer, Snapdrop, PairDrop, Wormhole, Smash, SwissTransfer, Filemail, Rentry, Pastebin, Google Drive & Dropbox.',
    keywords: 'file sharing alternatives, wetransfer alternatives, snapdrop alternatives, pastebin alternatives, rentry alternatives',
    chunk: 'AlternativesHubPage',
    changefreq: 'weekly',
    priority: '0.8',
    fallbackHtml: `
      <header style="max-width:800px;margin:2rem auto;padding:0 1rem;font-family:system-ui,-apple-system,sans-serif;color:#e2e8f0;line-height:1.6">
        <h1>Clip vs Top File Sharing &amp; Pastebin Tools</h1>
        <p>Honest side-by-side comparisons of Clip and Clip Beam against major cloud and peer-to-peer file sharing tools.</p>
        ${navLinks}
      </header>
      <main style="max-width:800px;margin:0 auto 2rem;padding:0 1rem;font-family:system-ui,-apple-system,sans-serif;color:#cbd5e1;line-height:1.6">
        <ul>
          ${Object.values(alternatives).map((a) => `<li><a href="${a.path}" style="color:#38bdf8">${esc(a.h1)}</a> — ${esc(a.description)}</li>`).join('\n          ')}
        </ul>
      </main>`,
  },
  {
    path: 'guides',
    canonical: 'https://clip.foo.ng/guides',
    title: 'File Sharing & Privacy Guides | Clip',
    description: 'Step-by-step guides to sharing 10 GB–50 GB+ files free without login, phone-to-PC QR sync, AES-256 encryption, and terminal curl file sharing.',
    keywords: 'file sharing guides, send large files free guide, share files without login, encrypted pastebin guide',
    chunk: 'GuidePage',
    changefreq: 'weekly',
    priority: '0.8',
    fallbackHtml: `
      <header style="max-width:800px;margin:2rem auto;padding:0 1rem;font-family:system-ui,-apple-system,sans-serif;color:#e2e8f0;line-height:1.6">
        <h1>Free File Sharing, P2P &amp; Privacy Guides</h1>
        <p>Practical guides on sending multi-gigabyte files without cloud limits, sharing across devices without accounts, and encrypting data locally.</p>
        ${navLinks}
      </header>
      <main style="max-width:800px;margin:0 auto 2rem;padding:0 1rem;font-family:system-ui,-apple-system,sans-serif;color:#cbd5e1;line-height:1.6">
        <ul>
          ${guides.map((g) => `<li><a href="/guides/${g.slug}" style="color:#38bdf8">${esc(g.h1)}</a> — ${esc(g.description)}</li>`).join('\n          ')}
        </ul>
      </main>`,
  },
]

const altRoutes = Object.values(alternatives).map((a) => ({
  path: a.path.replace(/^\//, ''),
  canonical: a.canonical,
  title: a.seoTitle,
  description: a.description,
  keywords: a.keywords,
  chunk: 'AlternativePage',
  changefreq: 'monthly',
  priority: '0.7',
  ld: () => [
    {
      '@context': 'https://schema.org',
      '@type': 'FAQPage',
      mainEntity: a.faq.map((f) => ({ '@type': 'Question', name: f.q, acceptedAnswer: { '@type': 'Answer', text: f.a } })),
    },
    {
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Clip', item: 'https://clip.foo.ng/' },
        { '@type': 'ListItem', position: 2, name: 'Alternatives', item: 'https://clip.foo.ng/alternatives' },
        { '@type': 'ListItem', position: 3, name: a.h1, item: a.canonical },
      ],
    },
  ],
  fallbackHtml: `
      <header style="max-width:800px;margin:2rem auto;padding:0 1rem;font-family:system-ui,-apple-system,sans-serif;color:#e2e8f0;line-height:1.6">
        <h1>${esc(a.h1)}</h1>
        <p>${esc(a.intro)}</p>
        ${navLinks}
      </header>
      <main style="max-width:800px;margin:0 auto 2rem;padding:0 1rem;font-family:system-ui,-apple-system,sans-serif;color:#cbd5e1;line-height:1.6">
        <section>
          <h2>${esc(a.columns.clip)} vs ${esc(a.columns.other)}</h2>
          <table border="1" cellpadding="8" style="width:100%;border-collapse:collapse;margin:1rem 0;color:#e2e8f0;border-color:#334155">
            <thead>
              <tr style="background:#1e293b">
                <th>Feature</th>
                <th>${esc(a.columns.clip)}</th>
                <th>${esc(a.columns.other)}</th>
              </tr>
            </thead>
            <tbody>
              ${a.rows.map((r) => `<tr><td><strong>${esc(r.feature)}</strong></td><td>${esc(r.clip)}</td><td>${esc(r.other)}</td></tr>`).join('\n              ')}
            </tbody>
          </table>
        </section>
        <section>
          <h2>${esc(a.whenOtherTitle)}</h2>
          <ul>
            ${a.whenOther.map((p) => `<li>${esc(p)}</li>`).join('\n            ')}
          </ul>
        </section>
        <section>
          <h2>Questions</h2>
          ${a.faq.map((f) => `<details><summary><strong>${esc(f.q)}</strong></summary><p>${esc(f.a)}</p></details>`).join('\n          ')}
        </section>
      </main>`,
}))

const guideRoutes = guides.map((g) => ({
  path: `guides/${g.slug}`,
  canonical: g.canonical,
  title: g.title,
  description: g.description,
  keywords: g.keywords,
  chunk: 'GuidePage',
  changefreq: 'monthly',
  priority: '0.8',
  ld: () => [
    {
      '@context': 'https://schema.org',
      '@type': 'FAQPage',
      mainEntity: g.faq.map((f) => ({ '@type': 'Question', name: f.q, acceptedAnswer: { '@type': 'Answer', text: f.a } })),
    },
    {
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Clip', item: 'https://clip.foo.ng/' },
        { '@type': 'ListItem', position: 2, name: 'Guides', item: 'https://clip.foo.ng/guides' },
        { '@type': 'ListItem', position: 3, name: g.h1, item: g.canonical },
      ],
    },
  ],
  fallbackHtml: `
      <header style="max-width:800px;margin:2rem auto;padding:0 1rem;font-family:system-ui,-apple-system,sans-serif;color:#e2e8f0;line-height:1.6">
        <h1>${esc(g.h1)}</h1>
        <p>${esc(g.intro)}</p>
        ${navLinks}
      </header>
      <main style="max-width:800px;margin:0 auto 2rem;padding:0 1rem;font-family:system-ui,-apple-system,sans-serif;color:#cbd5e1;line-height:1.6">
        <section>
          <h2>Key Takeaways</h2>
          <ul>${g.highlights.map((h) => `<li>${esc(h)}</li>`).join('')}</ul>
        </section>
        ${g.sections.map((s) => `<section><h2>${esc(s.heading)}</h2>${s.paragraphs.map((p) => `<p>${esc(p)}</p>`).join('')}</section>`).join('\n        ')}
        <section>
          <h2>Questions</h2>
          ${g.faq.map((f) => `<details><summary><strong>${esc(f.q)}</strong></summary><p>${esc(f.a)}</p></details>`).join('\n          ')}
        </section>
      </main>`,
}))

const localeRoutes = locales.map((l) => ({
  path: l.lang,
  lang: l.lang,
  keepHreflang: true,
  canonical: l.canonical,
  title: l.title,
  description: l.description,
  keywords: l.keywords,
  chunk: 'LocalePage',
  changefreq: 'weekly',
  priority: '0.8',
  ld: () => [
    {
      '@context': 'https://schema.org',
      '@type': 'FAQPage',
      inLanguage: l.lang,
      mainEntity: l.faq.map((f) => ({ '@type': 'Question', name: f.q, acceptedAnswer: { '@type': 'Answer', text: f.a } })),
    },
  ],
  fallbackHtml: `
      <header style="max-width:800px;margin:2rem auto;padding:0 1rem;font-family:system-ui,-apple-system,sans-serif;color:#e2e8f0;line-height:1.6">
        <h1>${esc(l.h1)}</h1>
        <p>${esc(l.subtitle)}</p>
        ${navLinks}
      </header>
      <main style="max-width:800px;margin:0 auto 2rem;padding:0 1rem;font-family:system-ui,-apple-system,sans-serif;color:#cbd5e1;line-height:1.6">
        <section>
          <h2>${esc(l.featuresTitle)}</h2>
          <ul>${l.features.map((f) => `<li><strong>${esc(f.title)}:</strong> ${esc(f.body)}</li>`).join('')}</ul>
        </section>
        <section>
          <h2>FAQ</h2>
          ${l.faq.map((f) => `<details><summary><strong>${esc(f.q)}</strong></summary><p>${esc(f.a)}</p></details>`).join('\n          ')}
        </section>
      </main>`,
}))

const allRoutes = [...coreRoutes, ...altRoutes, ...guideRoutes, ...localeRoutes]

for (const route of allRoutes) {
  let html = withPreload(template, route.chunk)

  if (route.lang) {
    html = html.replace(/<html lang="en">/, `<html lang="${route.lang}">`)
  }
  if (!route.keepHreflang) {
    html = stripHreflang(html)
  }

  html = html.replace(/<title>.*?<\/title>/s, `<title>${esc(route.title)}</title>`)
  html = html.replace(/<link rel="canonical" href=".*?" \/>/, `<link rel="canonical" href="${route.canonical}" />`)
  html = html.replace(/<meta name="description" content=".*?" \/>/, `<meta name="description" content="${esc(route.description)}" />`)
  if (route.keywords) {
    html = html.replace(/<meta name="keywords" content=".*?" \/>/, `<meta name="keywords" content="${esc(route.keywords)}" />`)
  }
  html = html.replace(/<meta property="og:title" content=".*?" \/>/, `<meta property="og:title" content="${esc(route.title)}" />`)
  html = html.replace(/<meta property="og:description" content=".*?" \/>/, `<meta property="og:description" content="${esc(route.description)}" />`)
  html = html.replace(/<meta property="og:url" content=".*?" \/>/, `<meta property="og:url" content="${route.canonical}" />`)
  html = html.replace(/<meta name="twitter:title" content=".*?" \/>/, `<meta name="twitter:title" content="${esc(route.title)}" />`)
  html = html.replace(/<meta name="twitter:description" content=".*?" \/>/, `<meta name="twitter:description" content="${esc(route.description)}" />`)
  html = html.replace(/<meta name="twitter:url" content=".*?" \/>/, `<meta name="twitter:url" content="${route.canonical}" />`)

  if (route.path === 'about') {
    const preload = ['/hero-left.webp', '/hero-right.webp'].map((href) => `<link rel="preload" as="image" href="${href}" fetchpriority="high" />`).join('\n    ')
    html = html.replace('</head>', `${preload}\n  </head>`)
  }

  html = stripPageLd(html)
  if (route.ld) {
    html = html.replace('</head>', `${route.ld().map(ldScript).join('\n')}\n  </head>`)
  }

  html = html.replace(/<div id="root">[\s\S]*?<\/div>/, `<div id="root">${route.fallbackHtml}</div>`)

  const outPath = path.join(distDir, `${route.path}.html`)
  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  fs.writeFileSync(outPath, html, 'utf8')
  console.log(`[SEO Generator] Generated ${outPath} (canonical: ${route.canonical})`)
}

// Generate single-source-of-truth sitemap.xml in both public/ and dist/
const today = '2026-12-09'
const sitemapEntries = [
  { loc: 'https://clip.foo.ng/', lastmod: today, changefreq: 'daily', priority: '1.0' },
  ...allRoutes.map((r) => ({
    loc: r.canonical,
    lastmod: today,
    changefreq: r.changefreq || 'monthly',
    priority: r.priority || '0.7',
  })),
]

const sitemapXml =
  `<?xml version="1.0" encoding="UTF-8"?>\n` +
  `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
  sitemapEntries
    .map(
      (e) =>
        `  <url>\n    <loc>${e.loc}</loc>\n    <lastmod>${e.lastmod}</lastmod>\n    <changefreq>${e.changefreq}</changefreq>\n    <priority>${e.priority}</priority>\n  </url>`,
    )
    .join('\n') +
  `\n</urlset>\n`

fs.writeFileSync(path.join(publicDir, 'sitemap.xml'), sitemapXml, 'utf8')
fs.writeFileSync(path.join(distDir, 'sitemap.xml'), sitemapXml, 'utf8')

// Sync robots.txt
const robotsTxt = [
  '# robots.txt for Clip File Sharing & Text Sharing',
  'User-agent: *',
  'Allow: /',
  'Allow: /about',
  'Allow: /live',
  'Allow: /beam',
  'Allow: /guides',
  'Allow: /alternatives',
  'Allow: /llms.txt',
  'Disallow: /api/',
  'Disallow: /admin',
  'Disallow: /r/',
  'Disallow: /z/',
  'Disallow: /f/',
  'Disallow: /b/',
  '',
  '# AI Search & Citation policy: Content-Signal: search=yes, ai-input=yes, ai-train=no',
  '# See https://clip.foo.ng/llms.txt for AI assistant context',
  '',
  'Sitemap: https://clip.foo.ng/sitemap.xml',
  '',
].join('\n')

fs.writeFileSync(path.join(publicDir, 'robots.txt'), robotsTxt, 'utf8')
fs.writeFileSync(path.join(distDir, 'robots.txt'), robotsTxt, 'utf8')

console.log(`[SEO Generator] Generated sitemap.xml with ${sitemapEntries.length} URLs and ${allRoutes.length} static pages!`)
