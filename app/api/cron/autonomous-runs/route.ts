import { processRunOutcomeNotices } from '@/lib/agent/run-outcome-delivery'
import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { resumePersistentGeneralPlan } from '@/lib/agent/persistent-general-plan'
import { resumeProcedureRun } from '@/lib/procedures/runtime'
import type { AgentActor } from '@/lib/agent/actor'
import { runQueuedTrainResearch } from '@/lib/agent/train-research'
import { resumePausedBrowserRun } from '@/lib/agent/browser-command'
import { runApprovedBrowserRun } from '@/lib/agent/approved-browser-worker'
import { sendWhatsApp } from '@/lib/whatsapp'
import { runQueuedRestaurantReservationResearch } from '@/lib/agent/restaurant-reservation'
import { sweepStaleRunningRuns, sweepAbandonedSignIns } from '@/lib/agent/stale-runs'
import { isCronAuthorized } from '@/lib/security/cron-auth'

export const dynamic = 'force-dynamic'
export const maxDuration = 300

// 15 Nov audit: the shared, constant-time check (was a local copy with a plain ===).
const authorized = (request: Request) => isCronAuthorized(request)

async function actorFor(telegramId:string|number):Promise<AgentActor|null> {
  // Exact owner (P0.1): exact decimal lookup, row must echo the id, unsafe ids refused (never rounded).
  if (typeof telegramId === 'number' && !Number.isSafeInteger(telegramId)) return null
  const owner = String(telegramId ?? '').trim()
  const legacy = Number(owner)
  if (!/^-?(?:0|[1-9]\d{0,18})$/.test(owner) || !Number.isSafeInteger(legacy) || String(legacy) !== owner) return null

  const {data,error}=await supabaseAdmin.from('users')
    .select('id,telegram_id,whatsapp_id,name')
    .eq('telegram_id', legacy).maybeSingle()
  if(error){console.error('AUTONOMOUS_CRON_ACTOR_FAILED:',error.message);return null}
  if(!data?.id||!data?.telegram_id)return null
  if (String(data.telegram_id) !== owner) return null
  return {
    userId:String(data.id),
    legacyTelegramId: legacy,
    whatsappId:String(data.whatsapp_id||''),
    name:String(data.name||'Gogo'),
  }
}

async function researchNoticePolicy(owner: string) {
  if ((globalThis as any).process?.env?.GOGO_HACHI_ENFORCEMENT !== '1') return 'legacy'
  return (await import('@/lib/agent/governed-model-call')).selectedModelOwner(owner).kind
}

async function notifyResearch(actor: AgentActor, runId: string, text: string, requiresGovernance: boolean) {
  const owner = String(actor.legacyTelegramId)
  const selection = await researchNoticePolicy(owner)
  if (selection === 'invalid' || (requiresGovernance && selection !== 'governed')) return 'blocked'
  if (selection === 'governed') {
    const { error } = await supabaseAdmin.from('conversations')
      .insert({ telegram_id: actor.legacyTelegramId, role: 'assistant', content: text.slice(0,4000) })
    if (error) throw new Error('research_notice_history_write_failed')
    const { deliverBrowserNotice } = await import('@/lib/agent/browser-notice-delivery')
    return await deliverBrowserNotice(runId, owner)
  }
  if (!actor.whatsappId) return 'skipped'
  await sendWhatsApp(actor.whatsappId,text)
  return 'legacy_sent'
}

export async function GET(request:Request){
  if(!authorized(request))return NextResponse.json({error:'unauthorized'},{status:401})
  try{
    // Runs stuck in "running" for hours lost their worker; close them so they stop showing as active work.
    const staleRunsClosed=await sweepStaleRunningRuns()
    const abandonedSignInsClosed=await sweepAbandonedSignIns().catch(()=>0)
    // Tracked flights near take-off/landing are checked every minute here (the watcher cron runs every 15).
    const flightTracks=await import('@/lib/agent/flight-track').then(m=>m.processDueFlightTracks(10)).catch(()=>({checked:0,alerted:0}))
    // Saved-ticket legs too: dueForCheck itself spaces checks (2 min near landing, otherwise 15–30).
    const flightLegs=await import('@/lib/agent/flight-leg-tracker').then(m=>m.runFlightLegTracker()).catch(()=>null)
    // A meeting with people starting in the next 10 minutes: one WhatsApp nudge with the join link.
    const meetingNudges=await import('@/lib/agent/meeting-nudge').then(m=>m.processMeetingNudges()).catch(()=>({checked:0,sent:0,skipped:0}))
    const outcomeNotices=await processRunOutcomeNotices({deadline:Date.now()+15_000,limit:5}).catch(()=>({checked:0,accepted:0,deferred:0,unknown:0,failed:1}))
    if ((globalThis as any).process?.env?.GOGO_HACHI_ENFORCEMENT === '1') {
      await import('@/lib/agent/browser-notice-delivery')
        .then(m => m.retryBrowserNotices(Date.now() + 10_000))
        .catch(() => console.error('BROWSER_NOTICE_RETRY_FAILED'))
    }
    // ---- voice_call: read finished Bolna calls and report the outcome ----
    let voiceCallsReported=0
    try{
      const voiceMod:any=await import('@/lib/agent/voice-call').catch(()=>null)
      if(typeof voiceMod?.processVoiceCalls==='function'&&voiceMod.voiceCallsEnabled())voiceCallsReported=await voiceMod.processVoiceCalls({send:sendWhatsApp})
    }catch(err:any){console.error('VOICE_CALL_CRON_FAILED:',String(err?.message||err).slice(0,160))}
    // ---- restaurant_reservation_research: durable WhatsApp handoff ----
    // Restaurant/provider inspection can legitimately exceed the ~42s WhatsApp budget.
    // The WhatsApp path persists the objective first; this 300s worker owns the browser
    // research and sends the grounded result back. No booking/payment is authorized here.
    let reservationResearchClaimed=0,reservationResearchDone=0,reservationResearchFailed=0,reservationResearchRequeued=0,reservationResearchNotificationFailed=0
    const reservationResearchStaleBefore=new Date(Date.now()-10*60_000).toISOString()
    const reservationResearchDayAgo=new Date(Date.now()-24*3600_000).toISOString()

    const {data:staleReservationResearch,error:staleReservationReadError}=await supabaseAdmin.from('agent_runs')
      .select('id,telegram_id,metadata_json,started_at')
      .eq('type','restaurant_reservation_research')
      .eq('status','running')
      .lte('updated_at',reservationResearchStaleBefore)
      .limit(10)
    if(staleReservationReadError)console.error('RESTAURANT_RESEARCH_STALE_READ_FAILED:',staleReservationReadError.message)
    for(const stale of staleReservationResearch||[]){
      const meta:any=stale.metadata_json||{}
      const at=new Date().toISOString()
      if(!meta.requeued&&String(stale.started_at||at)>reservationResearchDayAgo){
        const{data:requeued}=await supabaseAdmin.from('agent_runs').update({
          status:'queued',
          updated_at:at,
          metadata_json:{...meta,requeued:true,requeued_at:at},
        }).eq('id',stale.id).eq('status','running').select('id').maybeSingle()
        if(requeued?.id)reservationResearchRequeued++
      }else{
        await supabaseAdmin.from('agent_runs').update({
          status:'failed',error:'restaurant_research_stale_recovered',
          summary:'Background Gogo could not complete the reservation research.',
          completed_at:at,updated_at:at,
        }).eq('id',stale.id).eq('status','running')
        reservationResearchFailed++
      }
    }

    const {data:queuedReservationResearch,error:reservationQueueError}=await supabaseAdmin.from('agent_runs')
      .select('id,telegram_id,metadata_json')
      .eq('type','restaurant_reservation_research')
      .eq('status','queued')
      .order('updated_at',{ascending:true})
      .limit(1)
    if(reservationQueueError)console.error('RESTAURANT_RESEARCH_QUEUE_READ_FAILED:',reservationQueueError.message)
    for(const run of queuedReservationResearch||[]){
      const{data:claimed,error:claimError}=await supabaseAdmin.from('agent_runs').update({
        status:'running',updated_at:new Date().toISOString(),
      }).eq('id',run.id).eq('status','queued').select('id').maybeSingle()
      if(claimError){reservationResearchFailed++;console.error('RESTAURANT_RESEARCH_CLAIM_FAILED:',run.id,claimError.message);continue}
      if(!claimed?.id)continue
      reservationResearchClaimed++
      const actor=await actorFor(String(run.telegram_id))
      if(!actor){
        reservationResearchFailed++
        const at=new Date().toISOString()
        await supabaseAdmin.from('agent_runs').update({
          status:'failed',error:'restaurant_research_actor_missing',
          summary:'Background Gogo could not resume this reservation task because the user identity is unavailable.',
          completed_at:at,updated_at:at,
        }).eq('id',run.id).eq('status','running')
        continue
      }
      const requiresGovernance = run.metadata_json?.hachi_governance_required === true ||
        await researchNoticePolicy(String(run.telegram_id)) !== 'legacy'
      let result:Awaited<ReturnType<typeof runQueuedRestaurantReservationResearch>>
      try{
        result=await runQueuedRestaurantReservationResearch({actor,runId:String(run.id)})
        reservationResearchDone++
      }catch(err:any){
        reservationResearchFailed++
        console.error('RESTAURANT_RESEARCH_WORKER_FAILED:',run.id,err?.message||err)
        try{
          await notifyResearch(actor,String(run.id),'I could not verify completion of the reservation research. Check Activity for any saved proposal before deciding what to do next. This message does not confirm a booking or payment.',requiresGovernance)
        }catch{reservationResearchNotificationFailed++}
        continue
      }
      // A notification may have reached the provider even when its response failed.
      // Preserve the recorded research result; never send a contradictory fallback.
      let reservationResearchSent=false
      try{if(result?.text)reservationResearchSent=(await notifyResearch(actor,String(run.id),result.text,requiresGovernance))==='legacy_sent'}
      catch{reservationResearchNotificationFailed++;console.error('RESTAURANT_RESEARCH_NOTIFICATION_FAILED:',run.id)}
      // The sent reply is Gogo's latest turn: record it, so a short answer ("Goverdhan" after "What name should I
      // book under?") binds to the question it answers (the pending-question resolver checks the latest turn).
      if(reservationResearchSent){
        try{
          const{error:historyError}=await supabaseAdmin.from('conversations').insert({telegram_id:actor.legacyTelegramId,role:'assistant',content:result.text})
          if(historyError)console.error('RESTAURANT_RESEARCH_HISTORY_SAVE_FAILED:',run.id,historyError.message)
        }catch(err:any){console.error('RESTAURANT_RESEARCH_HISTORY_SAVE_FAILED:',run.id,err?.message||err)}
      }
    }

    const {data:runs,error}=await supabaseAdmin.from('agent_runs')
      .select('id,telegram_id,status,metadata_json,updated_at')
      .eq('type','autonomous')
      .in('status',['running','queued'])
      .order('updated_at',{ascending:true})
      .limit(20)
    if(error)throw new Error(`autonomous_cron_read_failed:${error.message}`)

    let checked=0,resumed=0,completed=0,failed=0,skipped=0
    const results:any[]=[]
    for(const run of runs||[]){
      checked++
      const meta:any=run.metadata_json||{}
      const isProcedure=meta.plan_kind==='procedure-plan-v1'&&meta.procedure?.id
      if(!meta.persistent_general_plan&&!isProcedure){skipped++;continue}
      // A goal run the creating request is still driving (goal intake): left alone until that request must be over.
      if(typeof meta.goal_live_until==='string'&&Date.parse(meta.goal_live_until)>Date.now()){skipped++;continue}
      const actor=await actorFor(String(run.telegram_id))
      if(!actor){skipped++;continue}
      try{
        const result=isProcedure
          ? await resumeProcedureRun({actor,runId:String(run.id),maxWaves:6})
          : await resumePersistentGeneralPlan({actor,runId:String(run.id),maxWaves:6})
        resumed++
        if(result.status==='completed')completed++
        results.push({runId:String(run.id),status:result.status,executed:result.executed})
      }catch(err:any){
        failed++
        console.error('AUTONOMOUS_CRON_RUN_FAILED:',run.id,err?.message||err)
        results.push({runId:String(run.id),status:'error'})
      }
    }
    // ---- secure_browser: continue safe read/draft work after WhatsApp timeout ----
    // WhatsApp only waits ~42s. If a provider is slow, the webhook pauses the run
    // instead of leaving the user with silence. The background worker claims that
    // exact timeout outcome and resumes the SAME persistent browser task. Execute-mode
    // work still requires its existing approval and is never auto-resumed here.
    let browserClaimed=0,browserDone=0,browserPaused=0,browserFailed=0,browserExpired=0
    const browserResumeCutoff=new Date(Date.now()-2*3600_000).toISOString()

    // Never resurrect ancient WhatsApp timeouts. Before this guard, a week-old
    // dentist-browser task was resumed after deployment and produced a confusing
    // out-of-context WhatsApp message. Expire old timeout rows silently instead.
    const {data:expiredBrowsers,error:expiredReadError}=await supabaseAdmin.from('agent_runs')
      .select('id,telegram_id')
      .eq('type','secure_browser')
      .eq('status','paused')
      .eq('error','whatsapp_browser_response_timeout')
      .lt('updated_at',browserResumeCutoff)
      .limit(20)
    if(expiredReadError)console.error('BROWSER_BACKGROUND_EXPIRED_READ_FAILED:',expiredReadError.message)
    for(const stale of expiredBrowsers||[]){
      const at=new Date().toISOString()
      const {data:expired}=await supabaseAdmin.from('agent_runs').update({
        status:'failed',
        error:'background_browser_resume_expired',
        summary:'This browser task expired before Background Gogo could safely resume it.',
        completed_at:at,
        updated_at:at,
      }).eq('id',stale.id)
        .eq('telegram_id',String(stale.telegram_id))
        .eq('status','paused')
        .eq('error','whatsapp_browser_response_timeout')
        .select('id')
        .maybeSingle()
      if(expired?.id)browserExpired++
    }

    const {data:pausedBrowsers,error:browserReadError}=await supabaseAdmin.from('agent_runs')
      .select('id,telegram_id,status,title,error,metadata_json,updated_at')
      .eq('type','secure_browser')
      .eq('status','paused')
      .eq('error','whatsapp_browser_response_timeout')
      .gte('updated_at',browserResumeCutoff)
      .order('updated_at',{ascending:true})
      .limit(3)
    if(browserReadError)console.error('BROWSER_BACKGROUND_QUEUE_READ_FAILED:',browserReadError.message)
    // One Events venue lookup per tick (each may take 100 s of this function's 300 s); the rest wait for the next one.
    let venueLookupRan=false
    for(const run of pausedBrowsers||[]){
      const meta:any=run.metadata_json||{}
      const mode=String(meta.mode||'read')
      if(mode==='execute'){browserPaused++;continue}
      if(meta.venue_browse===true||meta.venue_enquiry!==undefined){if(venueLookupRan)continue;venueLookupRan=true}
      const claimTag=`background_resume_claimed:${new Date().toISOString()}`
      const {data:claimed,error:claimError}=await supabaseAdmin.from('agent_runs')
        .update({error:claimTag,updated_at:new Date().toISOString()})
        .eq('id',run.id)
        .eq('telegram_id',String(run.telegram_id))
        .eq('status','paused')
        .eq('error','whatsapp_browser_response_timeout')
        .select('id')
        .maybeSingle()
      if(claimError){browserFailed++;console.error('BROWSER_BACKGROUND_CLAIM_FAILED:',run.id,claimError.message);continue}
      if(!claimed?.id)continue
      browserClaimed++
      const actor=await actorFor(String(run.telegram_id))
      if(!actor){
        browserFailed++
        const at=new Date().toISOString()
        await supabaseAdmin.from('agent_runs').update({
          status:'failed',error:'background_browser_actor_missing',
          summary:'Gogo could not resume this browser task because the user identity is unavailable.',
          completed_at:at,updated_at:at,
        }).eq('id',run.id).eq('telegram_id',String(run.telegram_id)).eq('status','paused')
        continue
      }
      // Events venue lookup (lib/events/venue-browse.ts): its own runner, never the general read below, which would
      // send the browser's written answer.
      if(meta.venue_browse===true||meta.venue_enquiry!==undefined){
        const {runVenueBrowseForRun}=await import('@/lib/agent/approved-browser-worker')
        // This function has 300 s for everything it does, so the read is given 100 s here; past that the person is told.
        const outcome=await runVenueBrowseForRun({id:String(run.id),telegram_id:String(run.telegram_id),metadata_json:meta},actor,100_000)
        if(outcome==='failed')browserFailed++;else browserDone++
        results.push({runId:String(run.id),status:outcome,browser:true})
        continue
      }
      try{
        const result=await resumePausedBrowserRun({actor,runId:String(run.id)})
        if(result.status==='completed')browserDone++;else browserPaused++
        if(actor.whatsappId&&result?.text){
          let host=''
          try{host=new URL(String(meta.url||'')).hostname}catch{}
          const taskLabel=host ? `your recent browser task on *${host}*` : 'your recent browser task'
          const text = result.status==='completed'
            ? `✅ Background Gogo finished ${taskLabel}\n\n${result.text}`
            : `Background Gogo continued ${taskLabel}, but it could not finish safely.\n\n${result.text}`
          if (meta.browser_governance_required === true || (globalThis as any).process?.env?.GOGO_HACHI_ENFORCEMENT === '1') {
            const { notifyBrowser } = await import('@/lib/agent/approved-browser-worker')
            await notifyBrowser(actor, String(run.id), meta, text)
          } else {
            await sendWhatsApp(actor.whatsappId, text)
          }
        }
        results.push({runId:String(run.id),status:result.status,browser:true})
      }catch(err:any){
        browserFailed++
        console.error('BROWSER_BACKGROUND_RESUME_FAILED:',run.id,err?.message||err)
        const at=new Date().toISOString()
        await supabaseAdmin.from('agent_runs').update({
          status:'failed',error:String(err?.message||'background_browser_resume_failed').slice(0,500),
          summary:'Gogo could not finish the background browser task.',completed_at:at,updated_at:at,
        }).eq('id',run.id).eq('telegram_id',String(run.telegram_id)).eq('status','paused')
      }
    }

    // ---- approved secure_browser execution (sweeper) ----
    // The WhatsApp approval triggers /api/agent/approved-browser directly, so this cron is a
    // safety net for approved runs still queued (for example when that trigger failed). Each
    // run goes through runApprovedBrowserRun(), which claims queued->running once.
    let approvedBrowserClaimed=0,approvedBrowserDone=0,approvedBrowserFailed=0
    const {data:queuedBrowserRuns,error:queuedBrowserError}=await supabaseAdmin.from('agent_runs')
      .select('id')
      .eq('type','secure_browser')
      .eq('status','queued')
      .order('updated_at',{ascending:true})
      .limit(5)
    if(queuedBrowserError)console.error('APPROVED_BROWSER_QUEUE_READ_FAILED:',queuedBrowserError.message)
    for(const run of (queuedBrowserRuns||[]) as any[]){
      const outcome=await runApprovedBrowserRun(String(run.id))
      if(outcome==='skipped')continue
      approvedBrowserClaimed++
      if(outcome==='completed')approvedBrowserDone++
      if(outcome==='failed')approvedBrowserFailed++
    }

    // ---- train_research: background execution ----
    // The WhatsApp webhook only ENQUEUES train runs (42s budget, function killed after
    // reply). This worker claims them with an optimistic lock, runs the browser with the
    // 300s budget, and pushes the outcome back over WhatsApp. Reuses the claim pattern
    // from booking-change-worker.ts.
    let trainClaimed=0,trainDone=0,trainFailed=0,trainRequeued=0
    const staleBefore=new Date(Date.now()-10*60_000).toISOString()
    const dayAgo=new Date(Date.now()-24*3600_000).toISOString()
    // Stale sweep: 'running' with no progress for 10 min means the function died.
    // Requeue once (persistent sandbox keeps the bootstrap, so the retry is fast); then fail.
    const {data:stale}=await supabaseAdmin.from('agent_runs').select('id,metadata_json,started_at').eq('type','train_research').eq('status','running').lte('updated_at',staleBefore).limit(10)
    for(const r of (stale||[]) as any[]){
      const meta:any=r.metadata_json||{};const at=new Date().toISOString()
      if(!meta.requeued&&String(r.started_at||at)>dayAgo){
        await supabaseAdmin.from('agent_runs').update({status:'queued',updated_at:at,metadata_json:{...meta,requeued:true,requeued_at:at}}).eq('id',r.id).eq('status','running')
        trainRequeued++
      }else{
        await supabaseAdmin.from('agent_runs').update({status:'failed',error:'stale_run_recovered',summary:'Gogo could not complete the train task.',completed_at:at,updated_at:at}).eq('id',r.id).eq('status','running')
        trainFailed++
      }
    }
    // One run per tick: a first-run bootstrap can use most of the 300s budget.
    const {data:queuedRuns,error:qErr}=await supabaseAdmin.from('agent_runs').select('id,telegram_id,metadata_json').eq('type','train_research').eq('status','queued').order('updated_at',{ascending:true}).limit(1)
    if(qErr)console.error('TRAIN_QUEUE_READ_FAILED:',qErr.message)
    for(const run of (queuedRuns||[]) as any[]){
      const {data:claimed}=await supabaseAdmin.from('agent_runs').update({status:'running',updated_at:new Date().toISOString()}).eq('id',run.id).eq('status','queued').select('id').maybeSingle()
      if(!claimed?.id)continue
      trainClaimed++
      const actor=await actorFor(String(run.telegram_id))
      if(!actor){trainFailed++;continue}
      const requiresGovernance = run.metadata_json?.hachi_governance_required === true ||
        await researchNoticePolicy(String(run.telegram_id)) !== 'legacy'
      let result: Awaited<ReturnType<typeof runQueuedTrainResearch>>
      try{
        result=await runQueuedTrainResearch({actor,runId:String(run.id)})
        if(result.status==='failed')trainFailed++;else trainDone++
        results.push({runId:String(run.id),status:result.status,train:true})
      }catch(err:any){
        trainFailed++
        console.error('TRAIN_WORKER_RUN_FAILED:',run.id,err?.message||err)
        const failedAt=new Date().toISOString()
        await supabaseAdmin.from('agent_runs').update({status:'failed',error:String(err?.message||'train_worker_failed').slice(0,500),summary:'Gogo could not complete the train task.',completed_at:failedAt,updated_at:failedAt}).eq('id',run.id).eq('status','running')
        try{await notifyResearch(actor,String(run.id),'I could not complete the train search. I did not invent timings or availability. Try again shortly, or check IRCTC directly.',requiresGovernance)}catch{}
        continue
      }
      if(result?.text){
        try{ await notifyResearch(actor,String(run.id),result.text,requiresGovernance) }
        catch{ console.error('TRAIN_WORKER_NOTIFICATION_FAILED:',run.id) }
      }
    }
    return NextResponse.json({ok:true,flightTracks,flightLegs,meetingNudges,outcomeNotices,voiceCallsReported,staleRunsClosed,abandonedSignInsClosed,approvedBrowserClaimed,approvedBrowserDone,approvedBrowserFailed,checked,resumed,completed,failed,skipped,reservationResearchClaimed,reservationResearchDone,reservationResearchFailed,reservationResearchRequeued,reservationResearchNotificationFailed,browserClaimed,browserDone,browserPaused,browserFailed,browserExpired,trainClaimed,trainDone,trainFailed,trainRequeued,results})
  }catch(err:any){
    console.error('AUTONOMOUS_CRON_FAILED:',err?.message||err)
    return NextResponse.json({ok:false,error:'autonomous_worker_failed'},{status:500})
  }
}
