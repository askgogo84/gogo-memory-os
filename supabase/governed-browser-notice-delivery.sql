begin;
set local lock_timeout = '5s';

alter table public.notification_deliveries
  drop constraint notification_deliveries_source_check,
  add constraint notification_deliveries_source_check
    check (source in ('briefing','followup','price_comparison','travel_research','watch_alert','run_outcome','browser_notice'));

create function public.begin_browser_notice_delivery(
  p_key text, p_token uuid, p_run uuid, p_status text, p_updated_at timestamptz
) returns boolean language plpgsql security invoker set search_path = '' as $$
declare
  job public.notification_deliveries;
begin
  if p_status is null or p_status not in ('paused','waiting_approval','completed','failed')
    or p_key is distinct from 'browser_notice/' || p_run::text || '/' || floor(extract(epoch from p_updated_at)*1000)::bigint::text then
    return false;
  end if;
  select * into job from public.notification_deliveries
    where delivery_key=p_key and claim_token=p_token and source='browser_notice'
      and channel='whatsapp' and state='claimed' and lease_until>clock_timestamp()
    for update;
  if not found then return false; end if;
  perform 1 from public.agent_runs
    where id=p_run and telegram_id::text=job.owner_id::text and type='secure_browser'
      and status=p_status and updated_at=p_updated_at for share;
  if not found then
    update public.notification_deliveries set state='cancelled',lease_until=null,updated_at=clock_timestamp()
      where delivery_key=p_key;
    return false;
  end if;
  update public.notification_deliveries set state='outcome_unknown',send_started_at=clock_timestamp(),updated_at=clock_timestamp()
    where delivery_key=p_key and lease_until>clock_timestamp();
  return found;
end $$;

create function public.due_browser_notice_deliveries(p_limit integer)
returns table(run_id uuid, owner_id text, delivery_key text)
language sql stable security invoker set search_path = '' as $$
  select r.id,j.owner_id::text,j.delivery_key
  from public.notification_deliveries j
  join public.agent_runs r on r.id::text=split_part(j.delivery_key,'/',2) and r.telegram_id::text=j.owner_id::text
  where j.source='browser_notice' and j.channel='whatsapp'
    and r.type='secure_browser' and r.status in ('paused','waiting_approval','completed','failed')
    and j.delivery_key='browser_notice/' || r.id::text || '/' || floor(extract(epoch from r.updated_at)*1000)::bigint::text
    and j.send_started_at is null and (j.retry_at is null or j.retry_at<=now())
    and (j.state='pending' or (j.state='claimed' and j.lease_until<now()))
  order by coalesce(j.retry_at,j.due_at),j.delivery_key limit greatest(1,least(coalesce(p_limit,5),20))
$$;

revoke all on function public.begin_browser_notice_delivery(text,uuid,uuid,text,timestamptz),
  public.due_browser_notice_deliveries(integer) from public,anon,authenticated,service_role;
grant execute on function public.begin_browser_notice_delivery(text,uuid,uuid,text,timestamptz),
  public.due_browser_notice_deliveries(integer) to service_role;
commit;
