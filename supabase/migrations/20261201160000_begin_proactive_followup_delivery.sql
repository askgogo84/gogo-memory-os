begin;
set local lock_timeout = '5s';

create function public.begin_proactive_followup_delivery(p_key text, p_token uuid) returns boolean
language plpgsql security invoker set search_path = '' as $$
declare
  job public.notification_deliveries;
  source_id uuid;
begin
  if p_key is null or p_key !~ '^followup:[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$' then
    return false;
  end if;
  source_id := split_part(p_key, ':', 2)::uuid;
  select * into job from public.notification_deliveries
    where delivery_key=p_key and claim_token=p_token and source='followup'
      and channel='whatsapp' and state='claimed' and lease_until>clock_timestamp()
    for update;
  if not found then return false; end if;

  perform 1 from public.agent_activity
    where id=source_id and telegram_id::text=job.owner_id::text and event_type='followup_sent'
      and metadata_json->>'delivery_key'=p_key
    for share;
  if not found then
    update public.notification_deliveries
      set state='cancelled', lease_until=null, updated_at=clock_timestamp()
      where delivery_key=p_key;
    return false;
  end if;

  update public.notification_deliveries
    set state='outcome_unknown', send_started_at=clock_timestamp(), updated_at=clock_timestamp()
    where delivery_key=p_key and lease_until>clock_timestamp();
  return found;
end $$;

revoke all on function public.begin_proactive_followup_delivery(text,uuid) from public,anon,authenticated,service_role;
grant execute on function public.begin_proactive_followup_delivery(text,uuid) to service_role;
commit;
