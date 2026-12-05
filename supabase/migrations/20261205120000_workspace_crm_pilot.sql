begin;
set local lock_timeout = '5s';

-- Workspace CRM rehearsal. This schema has no phone numbers, credentials or provider transport.
create table public.workspace_crm_pilots (
  workspace_id uuid primary key references public.workspaces(id) on delete cascade,
  expires_at timestamptz not null
);

create table public.workspace_crm_cases (
  workspace_id uuid not null references public.workspace_crm_pilots(workspace_id) on delete cascade,
  id text not null,
  contact text not null,
  inbound text not null,
  inbound_at timestamptz not null,
  consent text not null default 'unknown' check (consent in ('unknown', 'opted_in', 'opted_out')),
  stage text not null default 'new' check (stage in ('new', 'in_review', 'closed')),
  escalated boolean not null default false,
  approval text not null default 'none' check (approval in ('none', 'pending', 'approved', 'rejected')),
  requested_by text,
  approved_by text,
  requested_at timestamptz,
  revision integer not null default 1,
  reply_body text,
  reply_kind text check (reply_kind in ('text', 'template')),
  delivery text not null default 'none' check (delivery in ('none', 'simulated_accepted', 'simulated_delivered', 'simulated_read')),
  primary key (workspace_id, id)
);

alter table public.workspace_crm_pilots enable row level security;
alter table public.workspace_crm_cases enable row level security;
revoke all on public.workspace_crm_pilots, public.workspace_crm_cases from public, anon, authenticated, service_role;

-- Member authorization is checked inside SQL. Mutations lock the relevant
-- membership and case so concurrent revocation/retries cannot approve twice.
create function public.workspace_crm_read(p_workspace uuid, p_actor text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'expiresAt', p.expires_at,
    'cases', coalesce((
      select jsonb_agg((to_jsonb(c) - array['workspace_id', 'requested_by', 'approved_by']) || jsonb_build_object('requested_by_you', coalesce(c.requested_by = p_actor, false)) order by c.id)
      from public.workspace_crm_cases c where c.workspace_id = p.workspace_id
    ), '[]'::jsonb)
  )
  from public.workspace_crm_pilots p
  join public.workspace_members m on m.workspace_id = p.workspace_id and m.telegram_id = p_actor
  where p.workspace_id = p_workspace and p.expires_at > statement_timestamp();
$$;

create function public.workspace_crm_command(
  p_workspace uuid, p_actor text, p_case text, p_command text, p_revision integer
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  actor_role text;
  crm_case public.workspace_crm_cases%rowtype;
  receipt bigint;
  current_time_at_command timestamptz;
begin
  select role into actor_role from public.workspace_members
    where workspace_id = p_workspace and telegram_id = p_actor for share;
  if actor_role is null or actor_role = 'viewer' then
    return jsonb_build_object('error', 'forbidden');
  end if;

  if p_command = 'seed' then
    if actor_role not in ('owner', 'admin') then
      return jsonb_build_object('error', 'forbidden');
    end if;
    insert into public.workspace_crm_pilots values (p_workspace, statement_timestamp() + interval '30 days')
      on conflict do nothing;
    if not found then return jsonb_build_object('error', 'already_seeded'); end if;
    insert into public.workspace_crm_cases (workspace_id, id, contact, inbound, inbound_at) values
      (p_workspace, 'sample-current', 'Example Operations', 'Can you confirm the time of the internal training exercise?', statement_timestamp()),
      (p_workspace, 'sample-expired', 'Example Enablement', 'Please send the internal training exercise details.', statement_timestamp() - interval '25 hours');
  else
    select c.* into crm_case from public.workspace_crm_cases c
      join public.workspace_crm_pilots p using (workspace_id)
      where c.workspace_id = p_workspace and c.id = p_case and p.expires_at > statement_timestamp()
      for update of c;
    if not found then return jsonb_build_object('error', 'not_found'); end if;
    if crm_case.revision is distinct from p_revision then return jsonb_build_object('error', 'stale_case'); end if;
    current_time_at_command := clock_timestamp();

    case p_command
      when 'opt_in' then
        if crm_case.consent = 'opted_in' then return jsonb_build_object('error', 'invalid_transition'); end if;
        crm_case.consent := 'opted_in';
      when 'opt_out' then
        if crm_case.consent = 'opted_out' then return jsonb_build_object('error', 'invalid_transition'); end if;
        crm_case.consent := 'opted_out';
        if crm_case.approval in ('pending', 'approved') and crm_case.delivery = 'none' then
          crm_case.approval := 'rejected';
        end if;
      when 'review' then
        if crm_case.stage <> 'new' then return jsonb_build_object('error', 'invalid_transition'); end if;
        crm_case.stage := 'in_review';
      when 'close' then
        if crm_case.stage <> 'in_review' then return jsonb_build_object('error', 'invalid_transition'); end if;
        crm_case.stage := 'closed';
        if crm_case.approval in ('pending', 'approved') and crm_case.delivery = 'none' then
          crm_case.approval := 'rejected';
        end if;
      when 'escalate' then
        if crm_case.escalated or crm_case.stage = 'closed' then return jsonb_build_object('error', 'invalid_transition'); end if;
        crm_case.escalated := true;
        if crm_case.approval in ('pending', 'approved') and crm_case.delivery = 'none' then
          crm_case.approval := 'rejected';
        end if;
      when 'resolve_escalation' then
        if actor_role not in ('owner', 'admin') then return jsonb_build_object('error', 'forbidden'); end if;
        if not crm_case.escalated then return jsonb_build_object('error', 'invalid_transition'); end if;
        crm_case.escalated := false;
      when 'propose_text', 'propose_template' then
        if crm_case.approval in ('pending', 'approved') or crm_case.delivery <> 'none'
           or crm_case.consent <> 'opted_in' or crm_case.escalated or crm_case.stage <> 'in_review'
           or (p_command = 'propose_text' and current_time_at_command >= crm_case.inbound_at + interval '24 hours') then
          return jsonb_build_object('error', 'policy_denied');
        end if;
        crm_case.approval := 'pending';
        crm_case.requested_by := p_actor;
        crm_case.requested_at := current_time_at_command;
        crm_case.approved_by := null;
        crm_case.reply_kind := case when p_command = 'propose_text' then 'text' else 'template' end;
        crm_case.reply_body := case when crm_case.reply_kind = 'template'
          then 'training_exercise_update (en) · The fictional training exercise is at 10:00.'
          else 'The fictional training exercise is at 10:00.' end;
      when 'approve', 'reject' then
        if actor_role not in ('owner', 'admin') or crm_case.requested_by = p_actor then
          return jsonb_build_object('error', 'forbidden');
        end if;
        if crm_case.approval <> 'pending' and
           (p_command <> 'reject' or crm_case.approval <> 'approved' or crm_case.delivery <> 'none') then
          return jsonb_build_object('error', 'invalid_transition');
        end if;
        if p_command = 'reject' then
          crm_case.approval := 'rejected';
        elsif current_time_at_command >= crm_case.requested_at + interval '30 minutes' then
          return jsonb_build_object('error', 'policy_denied');
        else
          crm_case.approval := 'approved';
          crm_case.approved_by := p_actor;
        end if;
      when 'simulate_send' then
        if crm_case.approval <> 'approved' or crm_case.delivery <> 'none'
           or crm_case.requested_by <> p_actor or crm_case.consent <> 'opted_in' or crm_case.escalated
           or crm_case.stage <> 'in_review' or current_time_at_command >= crm_case.requested_at + interval '30 minutes'
           or (crm_case.reply_kind = 'text' and current_time_at_command >= crm_case.inbound_at + interval '24 hours') then
          return jsonb_build_object('error', 'policy_denied');
        end if;
        perform 1 from public.workspace_members where workspace_id = p_workspace
          and telegram_id = crm_case.approved_by and role in ('owner', 'admin') for share;
        if not found then return jsonb_build_object('error', 'policy_denied'); end if;
        crm_case.delivery := 'simulated_accepted';
      when 'simulate_delivered', 'simulate_read' then
        if (p_command = 'simulate_delivered' and crm_case.delivery <> 'simulated_accepted')
           or (p_command = 'simulate_read' and crm_case.delivery <> 'simulated_delivered') then
          return jsonb_build_object('error', 'invalid_transition');
        end if;
        crm_case.delivery := replace(p_command, 'simulate_', 'simulated_');
      else
        return jsonb_build_object('error', 'invalid_command');
    end case;

    update public.workspace_crm_cases set
      consent = crm_case.consent, stage = crm_case.stage, escalated = crm_case.escalated,
      approval = crm_case.approval, requested_by = crm_case.requested_by, approved_by = crm_case.approved_by,
      requested_at = crm_case.requested_at, reply_kind = crm_case.reply_kind, reply_body = crm_case.reply_body,
      delivery = crm_case.delivery, revision = revision + 1
      where workspace_id = p_workspace and id = p_case;
  end if;

  insert into public.workspace_audit_log (workspace_id, actor, action, target, metadata_json)
    values (p_workspace, p_actor, 'crm.synthetic.' || p_command, nullif(p_case, ''),
      jsonb_strip_nulls(jsonb_build_object('mode', 'synthetic', 'replyKind', crm_case.reply_kind, 'replyBody', crm_case.reply_body, 'priorRevision', crm_case.revision, 'delivery', crm_case.delivery)))
    returning id into receipt;
  return jsonb_build_object('receipt', receipt::text, 'mode', 'synthetic');
end;
$$;

revoke all on function public.workspace_crm_read(uuid, text) from public, anon, authenticated;
revoke all on function public.workspace_crm_command(uuid, text, text, text, integer) from public, anon, authenticated;
grant execute on function public.workspace_crm_read(uuid, text) to service_role;
grant execute on function public.workspace_crm_command(uuid, text, text, text, integer) to service_role;
commit;
