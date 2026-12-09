import { Link } from 'react-router-dom'
import { ArrowRight } from 'lucide-react'
import { SeoNav, SeoFooter } from '../components/SeoLayout'
import { useSeo } from '../lib/useSeo'
import ALTERNATIVES from '../lib/alternatives.json'
import '../styles/landing.css'
import '../styles/landing-sections.css'
import '../styles/alternative.css'

export default function AlternativesHubPage() {
  const items = Object.values(ALTERNATIVES)

  useSeo({
    title: 'Clip Alternatives & Comparisons - Free File & Text Sharing',
    description: 'Compare Clip and Clip Beam against WeTransfer, Snapdrop, PairDrop, Wormhole, Smash, SwissTransfer, Filemail, Rentry, Pastebin, Google Drive & Dropbox.',
    canonicalUrl: 'https://clip.foo.ng/alternatives',
  })

  return (
    <div className="alt-page">
      <SeoNav />

      <header className="alt-hero">
        <span className="sx-eyebrow">Honest comparisons</span>
        <h1>Clip vs Top File Sharing &amp; Pastebin Tools</h1>
        <p>Side-by-side comparisons of size limits, client-side AES-256 encryption, P2P browser transfers, custom links, and when another tool is the better fit.</p>
        <div className="lp-actions">
          <Link to="/" className="lp-btn lp-btn-primary">Create a clip <ArrowRight size={16} /></Link>
          <Link to="/beam" className="lp-btn lp-btn-ghost">Open Clip Beam</Link>
        </div>
      </header>

      <section className="sx-section">
        <div className="hub-grid">
          {items.map((item) => (
            <Link key={item.path} to={item.path} className="sx-card hub-card">
              <div className="sx-card-glow" />
              <span className="hub-eyebrow">{item.eyebrow}</span>
              <h2>{item.h1}</h2>
              <p>{item.description}</p>
              <span className="hub-link">Read comparison <ArrowRight size={14} /></span>
            </Link>
          ))}
        </div>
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
