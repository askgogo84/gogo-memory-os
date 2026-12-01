import {supabaseAdmin} from '@/lib/supabase-admin'
import {purgeFlightBookingPii} from './flight-booking'
import {resolveAgentActor} from './actor'
import {runQueuedTravelResearch} from './travel-research-queue'
import {deliverNotification} from '@/lib/services/notification-delivery'
import {sendWhatsApp,waitForWhatsAppSent} from '@/lib/whatsapp'

/**
 * Result cards, Phase 1 (docs/result-cards): the signed image link and caption for a completed flight run, or null.
 * The card is a best-effort extra; the text result is always sent as before.
 */
export async function flightResultCard(run:{id:string;telegram_id:string|number;status:string}, deps:{steps?:any[];appUrl?:string}={}){
  if(run.status!=='completed')return null
  // Loaded lazily: route harnesses stub this file's imports.
  const {flightCardModel,flightCardCaption}=await import('./flight-card')
  const {signCardToken}=await import('@/lib/security/card-link')
  let steps=deps.steps
  if(!steps){
    const {data,error}=await supabaseAdmin.from('agent_steps').select('output_json,completed_at').eq('run_id',run.id).eq('telegram_id',String(run.telegram_id)).eq('status','completed').order('completed_at',{ascending:false}).limit(5)
    if(error)return null
    steps=data||[]
  }
  const step=steps.find((s:any)=>s?.output_json?.inventoryType==='browser-verified')
  const model=step?flightCardModel({...step.output_json,observedAt:step.completed_at}):null
  if(!model)return null
  const token=await signCardToken(`flights.${run.id}`,String(run.telegram_id))
  if(!token)return null
  const base=(deps.appUrl||process.env.NEXT_PUBLIC_APP_URL||'https://app.askgogo.in').replace(/\/+$/,'')
  return {url:`${base}/api/cards/flights/${run.id}?o=${encodeURIComponent(String(run.telegram_id))}&t=${encodeURIComponent(token)}`,caption:flightCardCaption(model)}
}

export async function processTravelResearchQueue(deadline: number) {
  await purgeFlightBookingPii().catch(() => 0)
  const staleBefore = new Date(Date.now()-10*60_000).toISOString()
  const {data:stale,error:staleError} = await supabaseAdmin.from('agent_runs').select('id,metadata_json,updated_at')
    .eq('type','travel_research').eq('metadata_json->>background_travel','true').eq('status','running')
    .lte('updated_at',staleBefore).limit(10)
  if(staleError) throw new Error('travel_stale_read_failed')
  for(const run of stale || []) {
    const retried = run.metadata_json?.requeued === true
    const now = new Date().toISOString()
    const {error} = await supabaseAdmin.from('agent_runs').update(retried ? {
      status:'failed',completed_at:now,updated_at:now,error:'travel_worker_interrupted',
      summary:'The flight check was interrupted and could not finish.',
      metadata_json:{...run.metadata_json,result_text:'The flight check was interrupted and could not finish. No booking or payment was made.'},
    } : {status:'queued',updated_at:now,metadata_json:{...run.metadata_json,requeued:true}})
      .eq('id',run.id).eq('status','running').eq('updated_at',run.updated_at)
    if(error) throw new Error('travel_stale_write_failed')
  }
  const {data:queued,error:queueError} = await supabaseAdmin.from('agent_runs').select('id,telegram_id')
    .eq('type','travel_research').eq('metadata_json->>background_travel','true').eq('status','queued')
    .order('updated_at',{ascending:true}).limit(5)
  if(queueError) throw new Error('travel_worker_queue_failed')
  let claimed = 0
  for(const run of queued || []) {
    // 225s public flight read + 30s extraction/fallback/persistence/publication.
    // The browser also receives this absolute deadline after provider setup.
    if(Date.now()+255_000 >= deadline) break
    // One flight search per person at a time. Outbound and return searches share one browser session, so
    // running them together makes both fail. The next cron tick picks the waiting one up.
    const {data:running,error:runningError} = await supabaseAdmin.from('agent_runs').select('id')
      .eq('type','travel_research').eq('telegram_id',run.telegram_id).eq('status','running').limit(1)
    if(runningError) throw new Error('travel_worker_running_check_failed')
    if((running || []).length) continue
    const {data:claim,error} = await supabaseAdmin.from('agent_runs').update({status:'running',updated_at:new Date().toISOString()})
      .eq('id',run.id).eq('telegram_id',run.telegram_id).eq('type','travel_research').eq('status','queued').select('id').maybeSingle()
    if(error) throw new Error('travel_worker_claim_failed')
    if(!claim) continue
    claimed++
    try {
      const actor = await resolveAgentActor({telegramId:String(run.telegram_id),surface:'web'})
      await runQueuedTravelResearch(actor,String(run.id),deadline)
    } catch(error) {
      console.error('TRAVEL_WORKER_FAILED:',error instanceof Error ? error.message : 'unknown')
      // If the process dies rather than throwing, the stale sweep above recovers.
      const now = new Date().toISOString()
      const {error:saveError} = await supabaseAdmin.from('agent_runs').update({status:'failed',completed_at:now,updated_at:now,
        error:'travel_worker_failed',summary:'The flight check could not finish safely.'})
        .eq('id',run.id).eq('telegram_id',run.telegram_id).eq('status','running')
      if(saveError) throw new Error('travel_worker_failure_write_failed')
    }
  }
  const {data:terminal,error:deliveryReadError} = await supabaseAdmin.rpc('due_travel_research_deliveries',{p_limit:10})
  if(deliveryReadError) throw new Error('travel_delivery_queue_failed')
  let published = 0, deliveryFailures = 0
  for(const row of terminal || []) {
    if(Date.now() >= deadline) break
    const {data:run,error} = await supabaseAdmin.from('agent_runs').select('id,telegram_id,source,status,updated_at,summary,metadata_json')
      .eq('id',row.id).eq('telegram_id',row.telegram_id).eq('type','travel_research').in('status',['completed','failed']).maybeSingle()
    if(error) {deliveryFailures++;continue}
    if(!run || run.metadata_json?.notified) continue
    const text = String(run.metadata_json?.result_text || 'I could not complete the flight check safely. No booking or payment was confirmed.')
    try {
      if(run.source === 'web') {
        const {data,error:publishError} = await supabaseAdmin.rpc('publish_web_travel_result',{
          p_owner:String(run.telegram_id),p_run_id:run.id,p_content:text,
        })
        if(publishError) throw new Error('travel_web_publication_failed')
        if(data) published++
      } else if(run.source === 'whatsapp') {
        const actor = await resolveAgentActor({telegramId:String(run.telegram_id),surface:'web'})
        const owner = String(run.telegram_id)
        const purpose = 'background-outcome'
        const pinned = run.metadata_json?.hachi_governance_required === true
        const notice = 'Your flight research update is available in AskGogo.'
        let governedRequest: ReturnType<typeof import('./governed-whatsapp-delivery').governedOutcomeMessage> = null
        const usesGovernance = async () => {
          if (!pinned && process.env.GOGO_HACHI_ENFORCEMENT !== '1') return false
          const { selectedModelOwner } = await import('./governed-model-call')
          const selected = selectedModelOwner(owner)
          if (selected.kind === 'invalid' || (pinned && selected.kind !== 'governed')) throw new Error('travel_notice_governance_unavailable')
          return selected.kind === 'governed'
        }
        const ready = async () => {
          if (!actor.whatsappId || String(actor.legacyTelegramId) !== owner) return false
          if (!governedRequest) return true
          const [current, user] = await Promise.all([
            supabaseAdmin.from('agent_runs').select('telegram_id,source,status,updated_at,metadata_json')
              .eq('id',run.id).eq('telegram_id',owner).eq('type','travel_research').maybeSingle(),
            supabaseAdmin.from('users').select('telegram_id,access_status,whatsapp_id').eq('telegram_id',owner).maybeSingle(),
          ])
          if (current.error || user.error) throw new Error('travel_notice_readback_failed')
          const { isSuppressed } = await import('@/lib/bot/handlers/reminder-optout')
          return Date.now() < deadline && String(current.data?.telegram_id) === owner && current.data?.source === 'whatsapp' &&
            current.data.status === run.status && current.data.updated_at === run.updated_at &&
            current.data.metadata_json?.background_travel === true && current.data.metadata_json?.notified == null &&
            current.data.metadata_json?.result_text === run.metadata_json?.result_text &&
            String(user.data?.telegram_id) === owner && user.data?.access_status === 'active' &&
            user.data.whatsapp_id === actor.whatsappId && !await isSuppressed(owner,actor.whatsappId)
        }
        const status = await deliverNotification({
          key:`travel_research/${run.id}`,source:'travel_research',owner:actor.legacyTelegramId,channel:'whatsapp',due:run.updated_at,deadline,
          prepare:async token=>{
            if (!await usesGovernance()) return
            const { governedOutcomeMessage } = await import('./governed-whatsapp-delivery')
            governedRequest = governedOutcomeMessage(actor.whatsappId,notice,token,undefined,purpose)
            if (!governedRequest) throw new Error('travel_notice_template_unavailable')
          },
          ready,
          send:async token=>{
            if (governedRequest) {
              const { sendGovernedOutcomeMessage } = await import('./governed-whatsapp-delivery')
              return sendGovernedOutcomeMessage({owner,to:actor.whatsappId,text:notice,token,request:governedRequest,purpose,authorize:ready})
            }
            if (await usesGovernance()) {
              const { GovernedWhatsAppBlocked } = await import('@/lib/services/delivery-state')
              throw new GovernedWhatsAppBlocked('travel_notice_governance_changed')
            }
            // The card goes first and only once; a card failure never blocks or changes the text result.
            if(!run.metadata_json?.result_card_sent){
              try{
                const card=await flightResultCard(run as any)
                const cardMessage=card?await sendWhatsApp(actor.whatsappId,card.caption,card.url):null
                if(card&&cardMessage?.sid){
                  // 27 Oct live: the text arrived before the card (Twilio fetches the image first). Wait, bounded, for the card.
                  const cardStatus=await waitForWhatsAppSent(String(cardMessage.sid)).catch(()=>'unknown')
                  console.log('TRAVEL_RESULT_CARD_STATUS:',JSON.stringify({runId:run.id,status:cardStatus}))
                  run.metadata_json={...run.metadata_json,result_card_sent:true}
                  await supabaseAdmin.from('agent_runs').update({metadata_json:run.metadata_json}).eq('id',run.id).eq('telegram_id',String(run.telegram_id))
                  console.log('TRAVEL_RESULT_CARD_SENT:',JSON.stringify({runId:run.id}))
                }
              }catch(error){console.warn('TRAVEL_RESULT_CARD_FAILED:',error instanceof Error?error.message.slice(0,80):'unknown')}
            }
            return String((await sendWhatsApp(actor.whatsappId,text,undefined,process.env.TWILIO_STATUS_CALLBACK_URL?token:undefined))?.sid || '')
          },
          accepted:async()=>{
            const {error:markError} = await supabaseAdmin.from('agent_runs').update({metadata_json:{...run.metadata_json,notified:true}})
              .eq('id',run.id).eq('telegram_id',String(actor.legacyTelegramId)).is('metadata_json->>notified',null)
            if(markError) throw new Error('travel_delivery_marker_failed')
            const {error:historyError} = await supabaseAdmin.from('conversations').insert({telegram_id:actor.legacyTelegramId,role:'assistant',content:text})
            if(historyError) throw new Error('travel_delivery_history_failed')
            if (governedRequest) return
            // Questions asked while this search ran (lib/agent/brain.ts) are answered now, from the fresh results.
            try{
              const brain:any=await import('./brain')
              if(typeof brain?.answerFollowups==='function')await brain.answerFollowups({runId:run.id,telegramId:Number(actor.legacyTelegramId),send:(t:string)=>sendWhatsApp(actor.whatsappId,t)})
            }catch(error){console.warn('TRAVEL_FOLLOWUPS_FAILED:',error instanceof Error?error.message.slice(0,80):'unknown')}
          },
        })
        if(status === 'provider_accepted') published++
        if(['failed','persistence_failed','outcome_unknown'].includes(status)) deliveryFailures++
      }
    } catch(error) {deliveryFailures++;console.error('TRAVEL_RESULT_PUBLICATION_FAILED:',error instanceof Error ? error.message : 'unknown')}
  }
  return {claimed,published,deliveryFailures}
}
