import { Link } from 'react-router-dom'
import { ArrowRight } from 'lucide-react'
import { SeoNav, SeoFaq, SeoFooter } from '../components/SeoLayout'
import { useSeo } from '../lib/useSeo'
import ALTERNATIVES from '../lib/alternatives.json'
import '../styles/landing.css'
import '../styles/landing-sections.css'
import '../styles/alternative.css'

export type AlternativeKind = keyof typeof ALTERNATIVES

export default function AlternativePage({ kind }: { kind: AlternativeKind }) {
  const data = ALTERNATIVES[kind]

  useSeo({
    title: data.seoTitle,
    description: data.description,
    canonicalUrl: data.canonical,
  })

  return (
    <div className="alt-page">
      <SeoNav />

      <header className="alt-hero">
        <span className="sx-eyebrow">{data.eyebrow}</span>
        <h1>{data.h1}</h1>
        <p>{data.intro}</p>
        <div className="lp-actions">
          <Link to="/" className="lp-btn lp-btn-primary">Create a clip <ArrowRight size={16} /></Link>
          <Link to="/beam" className="lp-btn lp-btn-ghost">Open Clip Beam</Link>
        </div>
      </header>

      <section className="sx-section" id="compare">
        <div className="sx-head">
          <span className="sx-eyebrow">Side by side</span>
          <h2>How they <em>compare</em></h2>
          <p>Written to be useful rather than flattering: some rows favour Clip, and some favour the other tool.</p>
        </div>
        <div className="sx-compare-wrap">
          <table className="sx-compare-table">
            <thead>
              <tr>
                <th>Feature</th>
                <th className="sx-col-clip-head">{data.columns.clip}</th>
                <th>{data.columns.other}</th>
              </tr>
            </thead>
            <tbody>
              {data.rows.map((row) => (
                <tr key={row.feature}>
                  <td>{row.feature}</td>
                  <td className="sx-col-clip"><span className="sx-cell-val">{row.clip}</span></td>
                  <td><span className="sx-cell-dim">{row.other}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="alt-crosslink">
          Also read <Link to={data.crossLink.path}>{data.crossLink.label}</Link> or browse <Link to="/alternatives">all 13 comparisons</Link>.
        </p>
      </section>

      <section className="sx-section sx-section-narrow">
        <div className="sx-head">
          <span className="sx-eyebrow">Straight answer</span>
          <h2>{data.whenOtherTitle}</h2>
        </div>
        <div className="alt-prose">
          <ul>
            {data.whenOther.map((point) => (
              <li key={point}>{point}</li>
            ))}
          </ul>
        </div>
      </section>

      <section className="sx-section sx-section-narrow" id="faq">
        <div className="sx-head">
          <span className="sx-eyebrow">FAQ</span>
          <h2>Questions, <em>answered.</em></h2>
        </div>
        <SeoFaq items={data.faq} />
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
