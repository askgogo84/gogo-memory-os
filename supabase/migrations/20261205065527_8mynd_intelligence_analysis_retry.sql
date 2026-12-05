begin;

alter table public.intelligence_runs add column analysis_retry_at timestamptz;
grant update (report) on public.intelligence_reports to service_role;

create or replace function public.intelligence_complete(p_day date, p_status text, p_analysis jsonb)
returns boolean language plpgsql security invoker set search_path = '' as $$
begin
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
  ) scoped where run.day = p_day
  on conflict (workspace_id, profile, day) do update set report = excluded.report;
  delete from public.intelligence_runs where day < p_day - 90;
  return true;
end;
$$;

commit;
