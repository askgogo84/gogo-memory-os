import { supabaseAdmin } from '@/lib/supabase-admin'
import { exactSessionOwnerId } from '@/lib/dashboard/owner-identity'
import { redactSecretShapedText } from '@/lib/bot/memory-redaction'
import { capabilityPermissionLevel } from './adaptive-autonomy'
import { isHeadingOnlyObjective, isTitleOnlyObjective } from './browser-evidence'

export function browserRecallTarget(text: string) {
  const match = /^what (heading|title) did you find (?:on|for) (?:the )?([a-z0-9][a-z0-9.-]{3,80})(?: page)? in (?:the |my )?(?:most )?recent (?:AskGogo )?browser task[.!?]*(?:\s+(?:give|show) (?:me )?the (?:heading|title) and source only[.!?]*)?$/i.exec(text.trim())
  return match ? {kind: match[1].toLowerCase(), site: match[2].toLowerCase().replace(/^www\./, '')} : null
}

function publicSource(raw: unknown): URL | null {
  if (typeof raw !== 'string' || /redacted|withheld/i.test(raw)) return null
  try {
    const url = new URL(raw)
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password && !url.search && !url.hash ? url : null
  } catch {
    return null
  }
}

export async function tryRecallBrowserMetadata(ownerInput: string | number, text: string): Promise<string | null> {
  const request = browserRecallTarget(text)
  if (!request) return null
  const owner = exactSessionOwnerId(ownerInput)
  const absent = 'I found no verified browser result matching that site and field. Open the site in the browser and ask for its heading or title.'
  if (!owner || await capabilityPermissionLevel(ownerInput, 'browser') === 'off') return absent
  const {data, error} = await supabaseAdmin.from('agent_runs').select('id,metadata_json')
    .eq('telegram_id', owner).eq('type', 'secure_browser').eq('status', 'completed')
    .eq('metadata_json->>mode', 'read').is('metadata_json->>vault_credential_id', null)
    .gte('completed_at', new Date(Date.now() - 24 * 3600000).toISOString())
    .order('completed_at', {ascending: false}).limit(30)
  if (error) return absent
  const objectiveMatches = request.kind === 'heading' ? isHeadingOnlyObjective : isTitleOnlyObjective
  const run = data?.find(row => {
    const url = publicSource(row.metadata_json?.url)
    if (!url || !objectiveMatches(String(row.metadata_json?.objective ?? ''))) return false
    const host = url.hostname.replace(/^www\./, '')
    return request.site.includes('.') ? host === request.site : host.split('.')[0] === request.site
  })
  if (!run) return absent
  const {data: step, error: stepError} = await supabaseAdmin.from('agent_steps').select('output_json')
    .eq('telegram_id', owner).eq('run_id', run.id).eq('status', 'completed')
    .order('ordinal', {ascending: false}).limit(1).maybeSingle()
  const source = publicSource(step?.output_json?.sourceUrl)
  const heading = step?.output_json?.summary
  if (stepError || !source || source.hostname.replace(/^www\./, '') !== publicSource(run.metadata_json.url)?.hostname.replace(/^www\./, '') ||
      typeof heading !== 'string' || !heading.trim() ||
      heading.trim().length > 240 || /[\r\n]/.test(heading.trim())) return absent
  return redactSecretShapedText(heading.trim()) + '\n\nSource: ' + source.href
}
