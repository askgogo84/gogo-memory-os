begin;
create table public.living_knowledge_sources (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  id uuid not null default gen_random_uuid(),
  created_by text not null,
  kind text not null check (kind in ('document','meeting')),
  title text not null check (char_length(title) between 1 and 180),
  body text not null check (char_length(body) between 1 and 16000),
  revision integer not null default 1 check (revision > 0),
  updated_at timestamptz not null default now(),
  expires_at timestamptz not null,
  primary key (workspace_id,id),
  foreign key (workspace_id,created_by) references public.workspace_members(workspace_id,telegram_id) on delete cascade
);
alter table public.living_knowledge_sources enable row level security;
revoke all on public.living_knowledge_sources from public, anon, authenticated;
grant select,insert,update,delete on public.living_knowledge_sources to service_role;
create index living_knowledge_sources_expiry on public.living_knowledge_sources(workspace_id,expires_at);
create index living_knowledge_sources_creator on public.living_knowledge_sources(workspace_id,created_by);
create function public.living_knowledge_read(p_workspace uuid,p_actor text)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select case when not exists (
    select 1 from public.workspace_members m where m.workspace_id=p_workspace and m.telegram_id=p_actor and m.role in ('owner','admin','member','viewer')
  ) then null else coalesce((
    select jsonb_agg(to_jsonb(s) order by s.updated_at desc,s.id)
    from (select k.id,k.kind,k.title,k.body,k.revision,k.updated_at,k.expires_at
      from public.living_knowledge_sources k
      join public.workspace_members m on m.workspace_id=k.workspace_id and m.telegram_id=k.created_by
      where k.workspace_id=p_workspace and k.expires_at>statement_timestamp()
      and m.role in ('owner','admin','member','viewer')
      order by k.updated_at desc,k.id limit 21) s
  ),'[]'::jsonb) end
$$;
create function public.living_knowledge_write(p_workspace uuid,p_actor text,p_id uuid,p_expected integer,p_operation text,p_kind text,p_title text,p_body text,p_expires timestamptz)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare v_role text; v_revision integer; v_id uuid;
begin
  select role into v_role from public.workspace_members where workspace_id=p_workspace and telegram_id=p_actor for update;
  if v_role is null or v_role not in ('owner','admin') then return jsonb_build_object('error','forbidden'); end if;
  if p_operation not in ('put','delete') or p_id is null or p_expected is null or p_expected<0 then return jsonb_build_object('error','invalid'); end if;
  -- Serialize publishing and source limits per workspace, including distinct administrators.
  perform 1 from public.workspaces where id=p_workspace for update;
  if p_operation='put' then
    if p_kind is null or p_kind not in ('document','meeting') or p_title is null or char_length(btrim(p_title)) not between 1 and 180 or p_body is null or char_length(btrim(p_body)) not between 1 and 16000 or p_expires is null or p_expires<=now() or p_expires>now()+interval '90 days' then return jsonb_build_object('error','invalid'); end if;
    if p_expected=0 then
      if (select count(*) from public.living_knowledge_sources where workspace_id=p_workspace)>=100 then return jsonb_build_object('error','limit'); end if;
      insert into public.living_knowledge_sources(workspace_id,id,created_by,kind,title,body,expires_at) values(p_workspace,p_id,p_actor,p_kind,btrim(p_title),p_body,p_expires)
      on conflict do nothing returning id,revision into v_id,v_revision;
    else
      update public.living_knowledge_sources set kind=p_kind,title=btrim(p_title),body=p_body,revision=revision+1,updated_at=now(),expires_at=p_expires
      where workspace_id=p_workspace and id=p_id and revision=p_expected returning id,revision into v_id,v_revision;
    end if;
  else
    if p_expected=0 then return jsonb_build_object('error','invalid'); end if;
    delete from public.living_knowledge_sources where workspace_id=p_workspace and id=p_id and revision=p_expected returning id,revision into v_id,v_revision;
  end if;
  if v_id is null then return jsonb_build_object('error','conflict'); end if;
  insert into public.workspace_audit_log(workspace_id,actor,action,target,metadata_json)
  values(p_workspace,p_actor,'knowledge.'||p_operation,v_id::text,jsonb_build_object('revision',v_revision));
  return jsonb_build_object('id',v_id,'revision',v_revision,'operation',p_operation);
end
$$;
revoke all on function public.living_knowledge_read(uuid,text) from public,anon,authenticated;
revoke all on function public.living_knowledge_write(uuid,text,uuid,integer,text,text,text,text,timestamptz) from public,anon,authenticated;
grant execute on function public.living_knowledge_read(uuid,text) to service_role;
grant execute on function public.living_knowledge_write(uuid,text,uuid,integer,text,text,text,text,timestamptz) to service_role;
commit;
