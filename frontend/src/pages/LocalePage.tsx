import { useEffect } from 'react'
import { Link } from 'react-router-dom'
import { ArrowRight, Check } from 'lucide-react'
import { SeoNav, SeoFaq, SeoFooter } from '../components/SeoLayout'
import { useSeo } from '../lib/useSeo'
import LOCALES from '../lib/locales.json'
import '../styles/landing.css'
import '../styles/landing-sections.css'
import '../styles/alternative.css'

export type LocaleCode = 'es' | 'pt' | 'fr' | 'de' | 'hi' | 'id'

export default function LocalePage({ lang }: { lang: LocaleCode }) {
  const data = LOCALES.find((l) => l.lang === lang) ?? LOCALES[0]

  useSeo({
    title: data.title,
    description: data.description,
    canonicalUrl: data.canonical,
  })

  useEffect(() => {
    const prev = document.documentElement.lang
    document.documentElement.lang = data.lang
    return () => { document.documentElement.lang = prev || 'en' }
  }, [data.lang])

  return (
    <div className="alt-page">
      <SeoNav />

      <header className="alt-hero">
        <div className="lang-pills">
          <Link to="/">English</Link>
          {LOCALES.map((l) => (
            <Link key={l.lang} to={l.path} className={l.lang === data.lang ? 'is-active' : ''}>
              {l.label}
            </Link>
          ))}
        </div>
        <h1>{data.h1}</h1>
        <p>{data.subtitle}</p>
        <div className="lp-actions">
          <Link to="/" className="lp-btn lp-btn-primary">{data.ctaCreate} <ArrowRight size={16} /></Link>
          <Link to="/beam" className="lp-btn lp-btn-ghost">{data.ctaBeam}</Link>
          <Link to="/live" className="lp-btn lp-btn-ghost">{data.ctaLive}</Link>
        </div>
      </header>

      <section className="sx-section">
        <div className="sx-head">
          <h2>{data.featuresTitle}</h2>
        </div>
        <div className="hub-grid">
          {data.features.map((f) => (
            <div key={f.title} className="sx-card hub-card">
              <div className="sx-card-glow" />
              <span className="hub-eyebrow"><Check size={12} /> Clip</span>
              <h3>{f.title}</h3>
              <p>{f.body}</p>
            </div>
          ))}
        </div>
      </section>

      <section className="sx-section sx-section-narrow" id="faq">
        <div className="sx-head">
          <span className="sx-eyebrow">FAQ</span>
        </div>
        <SeoFaq items={data.faq} />
      </section>

      <section className="sx-cta">
        <div className="sx-cta-glow" />
        <h2>{data.ctaCreate}</h2>
        <div className="lp-actions">
          <Link to="/" className="lp-btn lp-btn-primary">{data.ctaCreate} <ArrowRight size={16} /></Link>
          <Link to="/beam" className="lp-btn lp-btn-ghost">{data.ctaBeam}</Link>
        </div>
      </section>

      <SeoFooter />
    </div>
  )
}
