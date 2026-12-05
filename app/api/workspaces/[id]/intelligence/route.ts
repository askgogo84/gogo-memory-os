import { isAgentSession, requireAgentSession } from '@/lib/agent/session'
import { capabilityComparison, isProfile } from '@/lib/intelligence/contracts'
import { workspaceIntelligence } from '@/lib/intelligence/store'

export const dynamic = 'force-dynamic'

const escape = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;')

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const headers = { 'Cache-Control': 'no-store' }
  if (process.env.INTELLIGENCE_ENABLED !== '1') return Response.json({ error: 'unavailable' }, { status: 404, headers })
  const session = await requireAgentSession(request)
  if (!isAgentSession(session)) return session
  const { id } = await params
  const query = new URL(request.url).searchParams
  const profile = query.get('profile') ?? 'product'
  if (!isProfile(profile)) return Response.json({ error: 'invalid_profile' }, { status: 400, headers })
  if (typeof session.telegramId === 'number' && !Number.isSafeInteger(session.telegramId)) return Response.json({ error: 'invalid_session' }, { status: 401, headers })
  try {
    const result = await workspaceIntelligence(id, String(session.telegramId), profile)
    if (!result) return Response.json({ error: 'report_unavailable' }, { status: 404, headers })
    const comparison = profile === 'product' ? capabilityComparison(result.report.evidence) : null
    if (query.get('format') === 'html') {
      const evidence = result.report.evidence.map(row => `<li id="${escape(row.id)}"><a rel="noreferrer" href="${escape(row.url)}">${escape(row.title)}</a> · ${escape(row.source)} · ${escape(row.status.replaceAll('_', ' '))}${row.deadline ? ` · closes ${escape(row.deadline)}` : ''}<p>${escape(row.excerpt)}</p></li>`).join('')
      const notes = result.report.recommendations.map(note => `<li>${escape(note.implication)}<p>${escape(note.next_step)}</p><p>Open question: ${escape(note.unknown)}</p><p>${note.evidence_ids.map((key, index) => `<a href="#${escape(key)}">Source ${index + 1}</a>`).join(' · ')}</p></li>`).join('')
      const comparisonHtml = comparison ? `<h2>${escape(comparison.capability)}</h2><ul>${comparison.vendors.map(vendor => `<li>${vendor.evidence_id ? `<a href="#${escape(vendor.evidence_id)}">${escape(vendor.vendor)}</a>` : escape(vendor.vendor)} · ${vendor.status}<p>${escape(vendor.limitation)}</p></li>`).join('')}</ul>` : ''
      const health = Object.entries(result.report.health).map(([name, state]) => `<li>${escape(name)} · ${escape(state)}</li>`).join('')
      return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>8mynd Intelligence</title><main><h1>8mynd Intelligence</h1><p>${escape(profile)} · ${escape(result.day)} · ${escape(result.report.status.replaceAll('_', ' '))}</p><nav aria-label="Intelligence profiles"><a href="?profile=product&amp;format=html">Product</a> · <a href="?profile=growth&amp;format=html">Growth</a> · <a href="?profile=research&amp;format=html">Research</a></nav>${comparisonHtml}<h2>Evidence</h2>${evidence ? `<ul>${evidence}</ul>` : '<p>No matching evidence.</p>'}${notes ? `<h2>Research proposals</h2><ul>${notes}</ul>` : ''}<details><summary>Source health</summary><ul>${health}</ul></details></main></html>`,
        { headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'", 'X-Content-Type-Options': 'nosniff' } })
    }
    return Response.json({ ...result, comparison }, { headers })
  } catch {
    return Response.json({ error: 'storage_unavailable' }, { status: 503, headers })
  }
}
