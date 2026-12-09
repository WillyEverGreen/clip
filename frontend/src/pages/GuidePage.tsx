import { Link, useParams } from 'react-router-dom'
import { ArrowRight, Check } from 'lucide-react'
import { SeoNav, SeoFaq, SeoFooter } from '../components/SeoLayout'
import { useSeo } from '../lib/useSeo'
import GUIDES from '../lib/guides.json'
import ExpiredPage from './ExpiredPage'
import '../styles/landing.css'
import '../styles/landing-sections.css'
import '../styles/alternative.css'

function GuidesHub() {
  useSeo({
    title: 'File Sharing & Privacy Guides | Clip',
    description: 'Step-by-step guides to sharing 10 GB–50 GB+ files free without login, phone-to-PC QR sync, AES-256 encryption, and terminal curl file sharing.',
    canonicalUrl: 'https://clip.foo.ng/guides',
  })

  return (
    <div className="alt-page">
      <SeoNav />

      <header className="alt-hero">
        <span className="sx-eyebrow">Guides &amp; workflows</span>
        <h1>Free File Sharing, P2P &amp; Privacy Guides</h1>
        <p>Practical guides on sending multi-gigabyte files without cloud caps, sharing notes without logging into shared computers, and encrypting data in your browser.</p>
        <div className="lp-actions">
          <Link to="/" className="lp-btn lp-btn-primary">Create a clip <ArrowRight size={16} /></Link>
          <Link to="/beam" className="lp-btn lp-btn-ghost">Open Clip Beam</Link>
        </div>
      </header>

      <section className="sx-section">
        <div className="hub-grid">
          {GUIDES.map((g) => (
            <Link key={g.slug} to={`/guides/${g.slug}`} className="sx-card hub-card">
              <div className="sx-card-glow" />
              <span className="hub-eyebrow">{g.eyebrow}</span>
              <h2>{g.h1}</h2>
              <p>{g.description}</p>
              <span className="hub-link">Read guide <ArrowRight size={14} /></span>
            </Link>
          ))}
        </div>
      </section>

      <section className="sx-cta">
        <div className="sx-cta-glow" />
        <h2>Stop emailing yourself files.</h2>
        <p>Open Clip and have a link in seconds.</p>
        <div className="lp-actions">
          <Link to="/" className="lp-btn lp-btn-primary">Create a clip <ArrowRight size={16} /></Link>
          <Link to="/live" className="lp-btn lp-btn-ghost">Start a live pad</Link>
        </div>
      </section>

      <SeoFooter />
    </div>
  )
}

export default function GuidePage({ slugOverride }: { slugOverride?: string }) {
  const params = useParams<{ slug?: string }>()
  const slug = slugOverride ?? params.slug

  if (!slug) return <GuidesHub />

  const guide = GUIDES.find((g) => g.slug === slug)
  if (!guide) return <ExpiredPage />

  return <SingleGuideView guide={guide} />
}

function SingleGuideView({ guide }: { guide: (typeof GUIDES)[number] }) {
  useSeo({
    title: guide.title,
    description: guide.description,
    canonicalUrl: guide.canonical,
  })

  return (
    <div className="alt-page">
      <SeoNav />

      <header className="alt-hero">
        <span className="sx-eyebrow">{guide.eyebrow}</span>
        <h1>{guide.h1}</h1>
        <p>{guide.intro}</p>
        <div className="lp-actions">
          <Link to={guide.ctaPath} className="lp-btn lp-btn-primary">{guide.ctaLabel} <ArrowRight size={16} /></Link>
          <Link to="/guides" className="lp-btn lp-btn-ghost">All Guides</Link>
        </div>
      </header>

      <section className="sx-section sx-section-narrow">
        <div className="sx-card guide-highlights">
          <div className="sx-card-glow" />
          <h2>Key takeaways</h2>
          <ul>
            {guide.highlights.map((item) => (
              <li key={item}><Check size={15} /> <span>{item}</span></li>
            ))}
          </ul>
        </div>
      </section>

      {guide.sections.map((sec) => (
        <section key={sec.heading} className="sx-section sx-section-narrow guide-body">
          <h2>{sec.heading}</h2>
          {sec.paragraphs.map((p) => (
            <p key={p}>{p}</p>
          ))}
        </section>
      ))}

      <section className="sx-section sx-section-narrow">
        <div className="sx-head">
          <span className="sx-eyebrow">Related</span>
          <h2>Explore <em>next.</em></h2>
        </div>
        <div className="guide-related">
          {guide.related.map((r) => (
            <Link key={r.path} to={r.path} className="guide-related-pill">
              {r.label} <ArrowRight size={14} />
            </Link>
          ))}
        </div>
      </section>

      <section className="sx-section sx-section-narrow" id="faq">
        <div className="sx-head">
          <span className="sx-eyebrow">FAQ</span>
          <h2>Questions, <em>answered.</em></h2>
        </div>
        <SeoFaq items={guide.faq} />
      </section>

      <section className="sx-cta">
        <div className="sx-cta-glow" />
        <h2>Share something in seconds.</h2>
        <p>No account, no upload queue, no email address.</p>
        <div className="lp-actions">
          <Link to="/" className="lp-btn lp-btn-primary">Create a clip <ArrowRight size={16} /></Link>
          <Link to="/beam" className="lp-btn lp-btn-ghost">Send with Beam</Link>
        </div>
      </section>

      <SeoFooter />
    </div>
  )
}
