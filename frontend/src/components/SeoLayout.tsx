import { useState } from 'react'
import { Link } from 'react-router-dom'
import { Plus } from 'lucide-react'
import Logo from './Logo'

export function SeoNav() {
  return (
    <nav className="lp-nav" aria-label="Main">
      <Link to="/about" className="lp-brand"><Logo size="sm" linkable={false} /></Link>
      <Link to="/">App</Link>
      <Link to="/beam">Beam</Link>
      <Link to="/live">Live Pad</Link>
      <Link to="/guides">Guides</Link>
      <Link to="/alternatives">Compare</Link>
      <Link to="/about">About</Link>
      <Link to="/" className="lp-nav-cta">Open app</Link>
    </nav>
  )
}

export function SeoFaq({ items }: { items: { q: string; a: string }[] }) {
  const [open, setOpen] = useState<number | null>(0)
  return (
    <div className="sx-faq">
      {items.map((f, i) => (
        <div key={f.q} className={`sx-faq-item ${open === i ? 'is-open' : ''}`}>
          <button type="button" onClick={() => setOpen(open === i ? null : i)} aria-expanded={open === i}>
            {f.q}
            <Plus size={18} />
          </button>
          <div className="sx-faq-body"><p>{f.a}</p></div>
        </div>
      ))}
    </div>
  )
}

export function SeoFooter() {
  return (
    <footer className="sx-footer">
      <div>
        <Link to="/about" className="lp-brand"><Logo size="sm" linkable={false} /></Link>
        <span>Temporary text and file sharing.</span>
      </div>
      <nav aria-label="Footer">
        <Link to="/">App</Link>
        <Link to="/beam">Beam</Link>
        <Link to="/live">Live Pad</Link>
        <Link to="/guides">Guides</Link>
        <Link to="/alternatives">Compare</Link>
        <Link to="/about">About</Link>
      </nav>
    </footer>
  )
}
