begin;

create table public.intelligence_runs (
  day date primary key,
  batch jsonb not null check (jsonb_typeof(batch) = 'object'),
  analysis jsonb,
  status text not null check (status in ('running', 'ready', 'evidence_only')),
  created_at timestamptz not null default now(),
  completed_at timestamptz
);

create table public.intelligence_profiles (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  profile text not null check (profile in ('product', 'growth', 'research')),
  primary key (workspace_id, profile)
);

create table public.intelligence_profile_members (
  workspace_id uuid not null,
  profile text not null,
  telegram_id text not null,
  primary key (workspace_id, profile, telegram_id),
  foreign key (workspace_id, profile) references public.intelligence_profiles on delete cascade,
  foreign key (workspace_id, telegram_id) references public.workspace_members on delete cascade
);

create table public.intelligence_reports (
  workspace_id uuid not null,
  profile text not null,
  day date not null references public.intelligence_runs on delete cascade,
  report jsonb not null,
  primary key (workspace_id, profile, day),
  foreign key (workspace_id, profile) references public.intelligence_profiles on delete cascade
);

alter table public.intelligence_runs enable row level security;
alter table public.intelligence_profiles enable row level security;
alter table public.intelligence_profile_members enable row level security;
alter table public.intelligence_reports enable row level security;
revoke all on public.intelligence_runs, public.intelligence_profiles, public.intelligence_profile_members,
  public.intelligence_reports from public, anon, authenticated, service_role;
grant select, insert, update, delete on public.intelligence_runs to service_role;
grant select, insert, delete on public.intelligence_profiles, public.intelligence_profile_members to service_role;
grant select, insert on public.intelligence_reports to service_role;

create function public.intelligence_complete(p_day date, p_status text, p_analysis jsonb)
returns boolean language plpgsql security invoker set search_path = '' as $$
begin
  -- Finalize a claimed run, and materialize the workspace-scoped jobs in one transaction.
  if p_status is null or p_status not in ('ready', 'evidence_only') then return false; end if;
  update public.intelligence_runs set status = p_status, analysis = p_analysis, completed_at = now()
    where day = p_day and status = 'running';
  if not found then return false; end if;

  insert into public.intelligence_reports (workspace_id, profile, day, report)
  select profile.workspace_id, profile.profile, run.day,
    jsonb_build_object('status', run.status, 'health', run.batch->'health', 'evidence', scoped.items,
      'recommendations', coalesce((select jsonb_agg(n.note) from jsonb_array_elements(run.analysis->'recommendations') n(note)
        where not exists (select 1 from jsonb_array_elements_text(n.note->'evidence_ids') citation(id)
          where not (citation.id = any(scoped.ids)))), '[]'::jsonb))
  from public.intelligence_profiles profile cross join public.intelligence_runs run
  cross join lateral (
    select coalesce(jsonb_agg(e.item order by e.position), '[]'::jsonb) as items,
           coalesce(array_agg(e.item->>'id'), array[]::text[]) as ids
    from jsonb_array_elements(run.batch->'evidence') with ordinality as e(item, position)
    where case profile.profile
      when 'product' then e.item->>'category' in ('competitor', 'engineering')
      when 'growth' then e.item->>'category' in ('fundraising', 'sales')
      when 'research' then e.item->>'category' in ('engineering', 'regulatory')
    end
  ) scoped where run.day = p_day;
  delete from public.intelligence_runs where day < p_day - 90;
  return true;
end;
$$;

create function public.intelligence_read(p_workspace uuid, p_actor text, p_profile text)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object('day', report.day, 'profile', report.profile, 'report', report.report)
  from public.intelligence_reports report
  join public.workspace_members member on member.workspace_id = report.workspace_id
  where report.workspace_id = p_workspace and member.telegram_id = p_actor and report.profile = p_profile
    and (member.role in ('owner', 'admin') or exists (
      select 1 from public.intelligence_profile_members grant_row
      where grant_row.workspace_id = report.workspace_id and grant_row.profile = report.profile
        and grant_row.telegram_id = member.telegram_id))
  order by report.day desc limit 1;
$$;

revoke all on function public.intelligence_complete(date, text, jsonb) from public, anon, authenticated;
revoke all on function public.intelligence_read(uuid, text, text) from public, anon, authenticated;
grant execute on function public.intelligence_complete(date, text, jsonb) to service_role;
grant execute on function public.intelligence_read(uuid, text, text) to service_role;

commit;
