import { timingSafeEqual } from 'node:crypto'

export const profiles = ['product', 'growth', 'research'] as const
export type Profile = typeof profiles[number]

export function isProfile(value: string): value is Profile {
  return profiles.some(profile => profile === value)
}

const categories = ['competitor', 'engineering', 'fundraising', 'sales', 'regulatory'] as const
const statuses = ['primary_source', 'reported', 'unknown'] as const
type Category = typeof categories[number]
type EvidenceStatus = typeof statuses[number]
export type Evidence = {
  id: string; title: string; url: string; category: Category; source: string; excerpt: string;
  status: EvidenceStatus; deadline: string | null; observed_at?: string; content_hash?: string;
}
export type Batch = { version: 1; evidence: Evidence[]; health: Record<string, 'ok' | 'partial' | 'unavailable'> }
export type Analysis = { model: string; recommendations: { evidence_ids: string[]; implication: string; next_step: string; unknown: string }[] }

export function researchEvidence(evidence: Evidence[]) {
  return categories.flatMap(category => evidence.filter(item => item.category === category && item.status === 'primary_source').slice(0, 4))
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid intelligence object')
  return value as Record<string, unknown>
}

function str(raw: unknown, max: number, required = true): string {
  if (typeof raw !== 'string' || raw.length > max || (required && !raw.trim())) throw new Error('invalid intelligence text')
  return raw.trim()
}

const hash = /^[a-f0-9]{64}$/

export function parseBatch(value: unknown): Batch {
  const batch = object(value)
  if (batch.version !== 1 || !Array.isArray(batch.evidence) || !batch.evidence.length || batch.evidence.length > 100) throw new Error('invalid batch')
  const health: Batch['health'] = Object.create(null)
  const entries = Object.entries(object(batch.health))
  if (!entries.length || entries.length > 20) throw new Error('invalid source health')
  for (const [key, state] of entries) {
    if (!/^[\w. :/-]{1,85}$/.test(key) || (state !== 'ok' && state !== 'partial' && state !== 'unavailable')) throw new Error('invalid source health')
    health[key] = state
  }
  const seen = new Set()
  const evidence = batch.evidence.map((raw): Evidence => {
    const row = object(raw)
    const id = str(row.id, 64)
    if (!hash.test(id) || seen.has(id)) throw new Error('invalid evidence identity')
    seen.add(id)
    const url = str(row.url, 2048)
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) throw new Error('invalid evidence URL')
    const category = categories.find(item => item === row.category)
    const status = statuses.find(item => item === row.status)
    if (!category || !status) throw new Error('invalid evidence type')
    const deadline = row.deadline == null ? null : str(row.deadline, 35)
    if (deadline && !Number.isFinite(Date.parse(deadline))) throw new Error('invalid deadline')
    const observed_at = row.observed_at == null ? undefined : str(row.observed_at, 35)
    const content_hash = row.content_hash == null ? undefined : str(row.content_hash, 64)
    if (observed_at && !Number.isFinite(Date.parse(observed_at)) || content_hash && !hash.test(content_hash)) throw new Error('invalid evidence metadata')
    return { id, title: str(row.title, 180), url, category, status, source: str(row.source, 120),
      excerpt: str(row.excerpt, 400, false), deadline, observed_at, content_hash }
  })
  return { version: 1, health, evidence }
}

export function parseAnalysis(raw: string, evidence: Evidence[], model: string): Analysis {
  const result = object(JSON.parse(raw))
  if (!Array.isArray(result.recommendations) || !result.recommendations.length || result.recommendations.length > 6) throw new Error('invalid analysis')
  const known = new Set(evidence.map(item => item.id))
  const recommendations = result.recommendations.map(value => {
    const row = object(value)
    if (!Array.isArray(row.evidence_ids) || !row.evidence_ids.length || row.evidence_ids.length > 4 ||
      row.evidence_ids.some(id => typeof id !== 'string' || !known.has(id))) throw new Error('invalid analysis citation')
    return { evidence_ids: [...new Set<string>(row.evidence_ids)], implication: str(row.implication, 400),
      next_step: str(row.next_step, 320), unknown: str(row.unknown, 260) }
  })
  return { model, recommendations }
}

export function tokenMatches(request: Request, expected: string | undefined) {
  if (!expected || expected.length < 32) return false
  const header = request.headers.get('authorization')
  if (!header?.startsWith('Bearer ')) return false
  const provided = Buffer.from(header.slice(7))
  const token = Buffer.from(expected)
  return provided.length === token.length && timingSafeEqual(provided, token)
}

export function proposals(evidence: Evidence[], target: 'journal' | 'hachi') {
  return evidence.filter(row => row.status === 'primary_source' &&
    ['competitor', 'engineering'].includes(row.category))
    .slice(0, 10).map(row => ({ id: row.id, title: row.title, source_url: row.url,
      evidence: row.excerpt, observed_at: row.observed_at, content_hash: row.content_hash,
      next_step: target === 'journal' ? 'Corroborate the evidence and prepare an original angle for editorial review.' :
        'Compare with owned product evidence and submit an isolated read-only investigation for review.',
      status: 'proposal_only', approval_required: true, execution_allowed: false }))
}

export function capabilityComparison(evidence: Evidence[]) {
  const capability = 'Meeting transcripts through MCP'
  return {
    capability,
    vendors: ['Granola', 'Fireflies', 'Gogo Meet'].map(vendor => {
      const row = evidence.find(item => item.category === 'competitor' && item.source === vendor && item.title === capability)
      return { vendor, status: row?.status === 'primary_source' ? 'documented' : 'unknown',
        source_url: row?.url ?? null, observed_at: row?.observed_at ?? null, evidence_id: row?.id ?? null,
        limitation: vendor === 'Gogo Meet' ? 'Requires first-party release or authenticated acceptance evidence.' :
          'Plan eligibility and live behavior require authenticated verification.' }
    }),
  }
}
