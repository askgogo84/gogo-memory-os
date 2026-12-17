begin;
set local lock_timeout = '5s';

create table public.dated_personal_preferences (
  id uuid primary key default gen_random_uuid(),
  telegram_id bigint not null references public.users(telegram_id) on delete cascade check (telegram_id <> 0),
  subject text not null check (char_length(subject) between 1 and 80),
  value text not null check (char_length(value) between 1 and 400),
  effective_on date not null,
  source text not null check (source in ('dashboard', 'whatsapp')),
  recorded_at timestamptz not null default now(),
  unique (telegram_id, subject, effective_on)
);

alter table public.dated_personal_preferences enable row level security;
revoke all on public.dated_personal_preferences from public, anon, authenticated, service_role;
grant select on public.dated_personal_preferences to service_role;

create function public.gogo_dated_preference(
  p_owner bigint, p_action text, p_subject text, p_on date,
  p_value text, p_source text
) returns jsonb language plpgsql security definer
set search_path = '' as $$
declare
  saved public.dated_personal_preferences%rowtype;
  deleted_count bigint;
  memory_allowed boolean;
begin
  if p_owner is null or p_owner = 0 then return jsonb_build_object('state','unavailable'); end if;
  -- Serialize version changes and forget-all with each other for this owner.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gogo:dated:' || p_owner::text, 0));
  perform 1 from public.users where telegram_id=p_owner and access_status='active' for share;
  if not found then return jsonb_build_object('state','unavailable'); end if;
  if p_action in ('forget','clear') then
    delete from public.dated_personal_preferences
      where telegram_id=p_owner and (p_action='clear' or subject=p_subject);
    get diagnostics deleted_count = row_count;
    return jsonb_build_object('state','forgotten','count',deleted_count);
  end if;
  select memory_enabled into memory_allowed from public.user_consent_settings where telegram_id=p_owner for share;
  if memory_allowed is false then return jsonb_build_object('state','disabled'); end if;
  if p_subject is null or char_length(p_subject) not between 1 and 80 or p_on is null then
    return jsonb_build_object('state','invalid');
  end if;
  if p_action='save' then
    if p_value is null or char_length(p_value) not between 1 and 400 or
       p_source is null or p_source not in ('dashboard','whatsapp') then
      return jsonb_build_object('state','invalid');
    end if;
    insert into public.dated_personal_preferences (telegram_id,subject,value,effective_on,source)
      values (p_owner,p_subject,p_value,p_on,p_source)
      on conflict (telegram_id,subject,effective_on) do nothing returning * into saved;
    if not found then
      select * into saved from public.dated_personal_preferences
        where telegram_id=p_owner and subject=p_subject and effective_on=p_on;
      if saved.value is distinct from p_value then return jsonb_build_object('state','conflict'); end if;
    end if;
    return jsonb_build_object('state','saved');
  end if;
  if p_action='read' then
    select * into saved from public.dated_personal_preferences
      where telegram_id=p_owner and subject=p_subject and effective_on<=p_on
      order by effective_on desc limit 1;
    if not found then return jsonb_build_object('state','missing'); end if;
    return jsonb_build_object('state','found','value',saved.value,'effectiveOn',saved.effective_on,
      'source',saved.source,'recordedAt',saved.recorded_at);
  end if;
  return jsonb_build_object('state','invalid');
end $$;

revoke all on function public.gogo_dated_preference(bigint,text,text,date,text,text) from public,anon,authenticated,service_role;
grant execute on function public.gogo_dated_preference(bigint,text,text,date,text,text) to service_role;
commit;
