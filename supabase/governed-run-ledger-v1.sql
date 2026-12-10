-- Draft migration: operator-configured, per-run and per-scope IST calendar-month budgets.
-- No defaults that enable spending. The service role may reserve and settle, not raise caps.
begin;
create table public.gogo_governed_policies (
  scope_kind text not null check(scope_kind in ('personal','workspace')),
  scope_id text not null,
  enabled boolean not null default false,
  valid_until timestamptz not null,
  run_seconds integer not null check(run_seconds between 1 and 600),
  run_cost_micros bigint not null check(run_cost_micros between 0 and 9007199254740991),
  run_tokens bigint not null check(run_tokens between 0 and 9007199254740991),
  run_model_calls integer not null check(run_model_calls between 0 and 100000),
  run_tool_calls integer not null check(run_tool_calls between 0 and 100000),
  month_cost_micros bigint not null check(month_cost_micros between 0 and 9007199254740991),
  month_tokens bigint not null check(month_tokens between 0 and 9007199254740991),
  month_model_calls bigint not null check(month_model_calls between 0 and 10000000),
  month_tool_calls bigint not null check(month_tool_calls between 0 and 10000000),
  -- Row-lock privilege only; service_role cannot change any substantive policy.
  lock_pad boolean not null default false check(lock_pad=false),
  require_actor_policy boolean not null default false check(scope_kind='workspace' or not require_actor_policy),
  primary key(scope_kind,scope_id),
  check ((scope_kind='personal' and scope_id ~ '^-?[1-9][0-9]{0,18}$') or
    (scope_kind='workspace' and scope_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'))
);
-- Optional enterprise hierarchy: operator-owned assignment and caps, pinned
-- to each run. Workspace lock serializes both member and department usage.
create table public.gogo_governed_departments (
  scope_kind text not null default 'workspace' check(scope_kind='workspace'),
  scope_id text not null,
  department_id text not null check(department_id ~ '^[A-Za-z0-9_-]{1,80}$'),
  enabled boolean not null default false,
  valid_until timestamptz not null,
  month_cost_micros bigint not null check(month_cost_micros between 0 and 9007199254740991),
  month_tokens bigint not null check(month_tokens between 0 and 9007199254740991),
  month_model_calls integer not null check(month_model_calls between 0 and 10000000),
  month_tool_calls integer not null check(month_tool_calls between 0 and 10000000),
  lock_pad boolean not null default false check(lock_pad=false),
  primary key(scope_id,department_id),
  foreign key(scope_kind,scope_id) references public.gogo_governed_policies(scope_kind,scope_id) on delete restrict
);
create table public.gogo_governed_workspace_actors (
  scope_id text not null,
  actor_id text not null check(actor_id ~ '^-?[1-9][0-9]{0,18}$'),
  department_id text not null,
  enabled boolean not null default false,
  valid_until timestamptz not null,
  month_cost_micros bigint not null check(month_cost_micros between 0 and 9007199254740991),
  month_tokens bigint not null check(month_tokens between 0 and 9007199254740991),
  month_model_calls integer not null check(month_model_calls between 0 and 10000000),
  month_tool_calls integer not null check(month_tool_calls between 0 and 10000000),
  lock_pad boolean not null default false check(lock_pad=false),
  primary key(scope_id,actor_id),
  foreign key(scope_id,department_id) references public.gogo_governed_departments(scope_id,department_id) on delete restrict
);
alter table public.gogo_governed_departments enable row level security;
alter table public.gogo_governed_workspace_actors enable row level security;
revoke all on public.gogo_governed_departments,public.gogo_governed_workspace_actors from public,anon,authenticated,service_role;
grant select on public.gogo_governed_departments,public.gogo_governed_workspace_actors to service_role;
grant update(lock_pad) on public.gogo_governed_departments,public.gogo_governed_workspace_actors to service_role;
create table public.gogo_governed_runs (
  scope_kind text not null,
  scope_id text not null,
  run_id text not null check(run_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  actor_id text not null check(actor_id ~ '^-?[1-9][0-9]{0,18}$'),
  department_id text,
  period_start date not null,
  deadline_at timestamptz not null,
  max_cost_micros bigint not null check(max_cost_micros between 0 and 9007199254740991),
  max_tokens bigint not null check(max_tokens between 0 and 9007199254740991),
  max_model_calls integer not null check(max_model_calls between 0 and 100000),
  max_tool_calls integer not null check(max_tool_calls between 0 and 100000),
  charged_cost_micros numeric(30,0) not null default 0 check(charged_cost_micros>=0),
  charged_tokens numeric(30,0) not null default 0 check(charged_tokens>=0),
  model_calls integer not null default 0 check(model_calls>=0),
  tool_calls integer not null default 0 check(tool_calls>=0),
  breached boolean not null default false,
  overrun boolean not null default false,
  primary key(scope_kind,scope_id,run_id),
  foreign key(scope_kind,scope_id) references public.gogo_governed_policies(scope_kind,scope_id) on delete restrict,
  check(scope_kind<>'personal' or scope_id=actor_id)
);
create index gogo_governed_period_idx on public.gogo_governed_runs(scope_kind,scope_id,period_start);
create index gogo_governed_actor_period_idx on public.gogo_governed_runs(scope_id,actor_id,period_start) where scope_kind='workspace';
create index gogo_governed_department_period_idx on public.gogo_governed_runs(scope_id,department_id,period_start) where scope_kind='workspace';
create table public.gogo_governed_attempts (
  scope_kind text not null, scope_id text not null, run_id text not null,
  attempt_id text not null check(attempt_id ~ '^[A-Za-z0-9_:-]{1,160}$'),
  kind text not null check(kind in ('model','tool')),
  reserved_cost_micros bigint not null check(reserved_cost_micros>=0),
  reserved_tokens bigint not null check(reserved_tokens>=0),
  actual_cost_micros bigint check(actual_cost_micros>=0),
  actual_tokens bigint check(actual_tokens>=0),
  state text not null default 'reserved' check(state in ('reserved','settled','unknown')),
  reserved_at timestamptz not null default clock_timestamp(),
  settled_at timestamptz,
  reconciliation_ref text,
  primary key(scope_kind,scope_id,run_id,attempt_id),
  foreign key(scope_kind,scope_id,run_id) references public.gogo_governed_runs(scope_kind,scope_id,run_id) on delete restrict
);
create index gogo_governed_pending_idx on public.gogo_governed_attempts(scope_kind,scope_id,run_id) where state in ('reserved','unknown');
alter table public.gogo_governed_policies enable row level security;
alter table public.gogo_governed_runs enable row level security;
alter table public.gogo_governed_attempts enable row level security;
revoke all on public.gogo_governed_policies,public.gogo_governed_runs,public.gogo_governed_attempts from public,anon,authenticated,service_role;
grant select on public.gogo_governed_policies to service_role;
grant update(lock_pad) on public.gogo_governed_policies to service_role;
grant select,insert,update on public.gogo_governed_runs,public.gogo_governed_attempts to service_role;

create function public.gogo_open_governed_run(p_scope_kind text,p_scope_id text,p_run_id text,p_actor_id text)
returns text language plpgsql security invoker set search_path='' as $$
declare
  pol public.gogo_governed_policies%rowtype;
  t timestamptz;
  m date;
  actor_policy public.gogo_governed_workspace_actors%rowtype;
  department public.gogo_governed_departments%rowtype;
begin
  if p_scope_kind is null or p_scope_kind not in ('personal','workspace') or p_scope_id is null or
    p_actor_id is null or p_actor_id !~ '^-?[1-9][0-9]{0,18}$' or
    p_run_id is null or p_run_id !~ '^[A-Za-z0-9_-]{1,128}$' or
    (p_scope_kind='personal' and p_scope_id is distinct from p_actor_id) then return 'invalid'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_scope_kind||':'||p_scope_id,0));
  t:=clock_timestamp();
  m:=date_trunc('month',t at time zone 'Asia/Kolkata')::date;
  select * into pol from public.gogo_governed_policies where scope_kind=p_scope_kind and scope_id=p_scope_id for share;
  if not found or not pol.enabled or pol.valid_until<=t then return 'unavailable'; end if;
  if p_scope_kind='workspace' and pol.require_actor_policy then
    select * into actor_policy from public.gogo_governed_workspace_actors where scope_id=p_scope_id and actor_id=p_actor_id for share;
    if not found or not actor_policy.enabled or actor_policy.valid_until<=t then return 'unavailable'; end if;
    select * into department from public.gogo_governed_departments where scope_id=p_scope_id and department_id=actor_policy.department_id for share;
    if not found or not department.enabled or department.valid_until<=t then return 'unavailable'; end if;
    perform 1 from public.workspace_members where workspace_id::text=p_scope_id and telegram_id::text=p_actor_id and role::text in ('owner','admin','member','viewer') for share;
    if not found then return 'unavailable'; end if;
  end if;
  insert into public.gogo_governed_runs(scope_kind,scope_id,run_id,actor_id,department_id,period_start,deadline_at,max_cost_micros,max_tokens,max_model_calls,max_tool_calls)
    values(p_scope_kind,p_scope_id,p_run_id,p_actor_id,actor_policy.department_id,m,
    least(t+make_interval(secs=>pol.run_seconds),pol.valid_until,((m+interval '1 month') at time zone 'Asia/Kolkata')),
    pol.run_cost_micros,pol.run_tokens,pol.run_model_calls,pol.run_tool_calls) on conflict do nothing;
  if not found then return 'duplicate'; end if;
  return 'opened';
end $$;

create function public.gogo_reserve_governed_attempt(
  p_scope_kind text,p_scope_id text,p_run_id text,p_actor_id text,p_attempt_id text,
  p_kind text,p_cost_micros bigint,p_tokens bigint
) returns text language plpgsql security invoker set search_path='' as $$
declare
  r public.gogo_governed_runs%rowtype;
  pol public.gogo_governed_policies%rowtype;
  totals record;
  actor_policy public.gogo_governed_workspace_actors%rowtype;
  department public.gogo_governed_departments%rowtype;
  actor_totals record;
  department_totals record;
begin
  if p_scope_kind is null or p_scope_kind not in ('personal','workspace') or p_scope_id is null or
    p_kind is null or p_kind not in ('model','tool') or p_attempt_id is null or
    p_attempt_id !~ '^[A-Za-z0-9_:-]{1,160}$' or p_cost_micros is null or p_tokens is null or
    p_cost_micros not between 0 and 9007199254740991 or p_tokens not between 0 and 9007199254740991 then return 'invalid'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_scope_kind||':'||p_scope_id,0));
  select * into pol from public.gogo_governed_policies where scope_kind=p_scope_kind and scope_id=p_scope_id for share;
  if not found or not pol.enabled or pol.valid_until<=clock_timestamp() then return 'unavailable'; end if;
  select * into r from public.gogo_governed_runs where scope_kind=p_scope_kind and scope_id=p_scope_id and run_id=p_run_id and actor_id=p_actor_id for update;
  if not found then return 'unavailable'; end if;
  if r.breached then return 'breach'; end if;
  if r.deadline_at<=clock_timestamp() or r.period_start<>date_trunc('month',clock_timestamp() at time zone 'Asia/Kolkata')::date then return 'deadline'; end if;
  -- Pending attempts never refund automatically. Unresolved outcomes in prior months also block.
  if exists(select 1 from public.gogo_governed_attempts a join public.gogo_governed_runs z using(scope_kind,scope_id,run_id)
    where a.scope_kind=p_scope_kind and a.scope_id=p_scope_id and (a.state='unknown' or (a.state='reserved' and z.deadline_at<=clock_timestamp()))) then return 'unresolved'; end if;
  if exists(select 1 from public.gogo_governed_attempts where scope_kind=p_scope_kind and scope_id=p_scope_id and run_id=p_run_id and attempt_id=p_attempt_id) then return 'duplicate'; end if;
  select coalesce(sum(charged_cost_micros),0) as cost,coalesce(sum(charged_tokens),0) as tokens,
    coalesce(sum(model_calls),0) as models,coalesce(sum(tool_calls),0) as tools,coalesce(bool_or(overrun),false) as breached
    into totals from public.gogo_governed_runs where scope_kind=p_scope_kind and scope_id=p_scope_id and period_start=r.period_start;
  if totals.breached then return 'breach'; end if;
  if (p_kind='model' and (r.model_calls>=least(r.max_model_calls,pol.run_model_calls) or totals.models>=pol.month_model_calls))
    or (p_kind='tool' and (r.tool_calls>=least(r.max_tool_calls,pol.run_tool_calls) or totals.tools>=pol.month_tool_calls)) then return 'steps'; end if;
  if r.charged_cost_micros+p_cost_micros>least(r.max_cost_micros,pol.run_cost_micros) or totals.cost+p_cost_micros>pol.month_cost_micros then return 'cost'; end if;
  if r.charged_tokens+p_tokens>least(r.max_tokens,pol.run_tokens) or totals.tokens+p_tokens>pol.month_tokens then return 'tokens'; end if;
  -- Recheck membership, assignments and all caps while holding the same
  -- workspace lock; a changed department cannot reset a member's spend.
  if p_scope_kind='workspace' and (pol.require_actor_policy or r.department_id is not null) then
    if not pol.require_actor_policy or r.department_id is null then return 'unavailable'; end if;
    select * into actor_policy from public.gogo_governed_workspace_actors where scope_id=p_scope_id and actor_id=p_actor_id for share;
    if not found or not actor_policy.enabled or actor_policy.valid_until<=clock_timestamp() or actor_policy.department_id<>r.department_id then return 'unavailable'; end if;
    select * into department from public.gogo_governed_departments where scope_id=p_scope_id and department_id=r.department_id for share;
    if not found or not department.enabled or department.valid_until<=clock_timestamp() then return 'unavailable'; end if;
    perform 1 from public.workspace_members where workspace_id::text=p_scope_id and telegram_id::text=p_actor_id and role::text in ('owner','admin','member','viewer') for share;
    if not found then return 'unavailable'; end if;
    select coalesce(sum(charged_cost_micros),0) as cost,coalesce(sum(charged_tokens),0) as tokens,coalesce(sum(model_calls),0) as models,coalesce(sum(tool_calls),0) as tools
      into actor_totals from public.gogo_governed_runs where scope_kind='workspace' and scope_id=p_scope_id and actor_id=p_actor_id and period_start=r.period_start;
    select coalesce(sum(charged_cost_micros),0) as cost,coalesce(sum(charged_tokens),0) as tokens,coalesce(sum(model_calls),0) as models,coalesce(sum(tool_calls),0) as tools
      into department_totals from public.gogo_governed_runs where scope_kind='workspace' and scope_id=p_scope_id and department_id=r.department_id and period_start=r.period_start;
    if actor_totals.cost+p_cost_micros>actor_policy.month_cost_micros or department_totals.cost+p_cost_micros>department.month_cost_micros then return 'cost'; end if;
    if actor_totals.tokens+p_tokens>actor_policy.month_tokens or department_totals.tokens+p_tokens>department.month_tokens then return 'tokens'; end if;
    if (p_kind='model' and (actor_totals.models>=actor_policy.month_model_calls or department_totals.models>=department.month_model_calls)) or
       (p_kind='tool' and (actor_totals.tools>=actor_policy.month_tool_calls or department_totals.tools>=department.month_tool_calls)) then return 'steps'; end if;
  end if;
  insert into public.gogo_governed_attempts(scope_kind,scope_id,run_id,attempt_id,kind,reserved_cost_micros,reserved_tokens)
    values(p_scope_kind,p_scope_id,p_run_id,p_attempt_id,p_kind,p_cost_micros,p_tokens);
  update public.gogo_governed_runs set charged_cost_micros=charged_cost_micros+p_cost_micros,
    charged_tokens=charged_tokens+p_tokens,model_calls=model_calls+(p_kind='model')::integer,tool_calls=tool_calls+(p_kind='tool')::integer
    where scope_kind=p_scope_kind and scope_id=p_scope_id and run_id=p_run_id;
  return 'reserved';
end $$;

-- Invoker-only internal settlement; receipt-based reconciliation remains operator-only.
create function public.gogo_finish_governed_attempt(
  p_scope_kind text,p_scope_id text,p_run_id text,p_actor_id text,p_attempt_id text,
  p_cost_micros bigint,p_tokens bigint,p_receipt_ref text
) returns text language plpgsql security invoker set search_path='' as $$
declare
  r public.gogo_governed_runs%rowtype;
  a public.gogo_governed_attempts%rowtype;
  exceeded boolean;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_scope_kind||':'||p_scope_id,0));
  select * into r from public.gogo_governed_runs where scope_kind=p_scope_kind and scope_id=p_scope_id and run_id=p_run_id and actor_id=p_actor_id for update;
  if not found then return 'unavailable'; end if;
  select * into a from public.gogo_governed_attempts where scope_kind=p_scope_kind and scope_id=p_scope_id and run_id=p_run_id and attempt_id=p_attempt_id;
  if not found then return 'unavailable'; end if;
  if p_receipt_ref is not null then
    if current_user in ('service_role','anon','authenticated') then return 'unavailable'; end if;
    if p_receipt_ref !~ '^[A-Za-z0-9_:.@/-]{1,200}$' or (a.state<>'unknown' and not(a.state='reserved' and r.deadline_at<=clock_timestamp()))
      or p_cost_micros is null or p_tokens is null or p_cost_micros not between 0 and 9007199254740991 or p_tokens not between 0 and 9007199254740991 then return 'invalid'; end if;
  elsif a.state<>'reserved' then return 'duplicate'; end if;
  if p_cost_micros is null or p_tokens is null or p_cost_micros not between 0 and 9007199254740991 or p_tokens not between 0 and 9007199254740991 then
    update public.gogo_governed_attempts set state='unknown',settled_at=clock_timestamp()
      where scope_kind=p_scope_kind and scope_id=p_scope_id and run_id=p_run_id and attempt_id=p_attempt_id;
    update public.gogo_governed_runs set breached=true where scope_kind=p_scope_kind and scope_id=p_scope_id and run_id=p_run_id;
    return 'unknown';
  end if;
  exceeded:=p_cost_micros>a.reserved_cost_micros or p_tokens>a.reserved_tokens;
  update public.gogo_governed_attempts set state='settled',actual_cost_micros=p_cost_micros,actual_tokens=p_tokens,
    settled_at=clock_timestamp(),reconciliation_ref=p_receipt_ref
    where scope_kind=p_scope_kind and scope_id=p_scope_id and run_id=p_run_id and attempt_id=p_attempt_id;
  update public.gogo_governed_runs set charged_cost_micros=charged_cost_micros-a.reserved_cost_micros+p_cost_micros,
    charged_tokens=charged_tokens-a.reserved_tokens+p_tokens,breached=breached or exceeded,overrun=overrun or exceeded
    where scope_kind=p_scope_kind and scope_id=p_scope_id and run_id=p_run_id;
  if exceeded then return 'breach'; end if;
  return 'settled';
end $$;
create function public.gogo_settle_governed_attempt(
  p_scope_kind text,p_scope_id text,p_run_id text,p_actor_id text,p_attempt_id text,p_cost_micros bigint,p_tokens bigint
) returns text language sql security invoker set search_path='' as $$
  select public.gogo_finish_governed_attempt(p_scope_kind,p_scope_id,p_run_id,p_actor_id,p_attempt_id,p_cost_micros,p_tokens,null);
$$;
revoke all on function public.gogo_open_governed_run(text,text,text,text) from public,anon,authenticated,service_role;
revoke all on function public.gogo_reserve_governed_attempt(text,text,text,text,text,text,bigint,bigint) from public,anon,authenticated,service_role;
revoke all on function public.gogo_finish_governed_attempt(text,text,text,text,text,bigint,bigint,text) from public,anon,authenticated,service_role;
revoke all on function public.gogo_settle_governed_attempt(text,text,text,text,text,bigint,bigint) from public,anon,authenticated,service_role;
grant execute on function public.gogo_open_governed_run(text,text,text,text) to service_role;
grant execute on function public.gogo_reserve_governed_attempt(text,text,text,text,text,text,bigint,bigint) to service_role;
grant execute on function public.gogo_finish_governed_attempt(text,text,text,text,text,bigint,bigint,text) to service_role;
grant execute on function public.gogo_settle_governed_attempt(text,text,text,text,text,bigint,bigint) to service_role;
-- Verified provider ceilings, configured by the operator, never by the model.
create table public.gogo_governed_model_prices (
  model text primary key check(model ~ '^[A-Za-z0-9_.:-]{1,150}$'),
  max_total_tokens bigint not null check(max_total_tokens between 1 and 9007199254740991),
  micros_per_token bigint not null check(micros_per_token between 1 and 9007199254740991),
  valid_until timestamptz not null,
  verified_source text not null check(length(trim(verified_source)) between 1 and 300)
);
alter table public.gogo_governed_model_prices enable row level security;
revoke all on public.gogo_governed_model_prices from public,anon,authenticated,service_role;
grant select on public.gogo_governed_model_prices to service_role;
-- Exact bounded search shapes, with independent operator-reviewed ceilings.
create table public.gogo_governed_search_prices (
  operation text primary key check(operation in ('tavily.basic.v1','serper.search.v1','parallel.fast.v1')),
  max_cost_micros bigint not null check(max_cost_micros between 1 and 9007199254740991),
  valid_until timestamptz not null,
  verified_source text not null check(length(trim(verified_source)) between 1 and 300)
);
alter table public.gogo_governed_search_prices enable row level security;
revoke all on public.gogo_governed_search_prices from public,anon,authenticated,service_role;
grant select on public.gogo_governed_search_prices to service_role;
-- Reviewed descriptive revisions only: executable code and capability gates stay
-- in the static registry. Independent receipts are operator-owned and immutable
-- to the app's service role. The app cannot fabricate a test or security receipt.
create table public.gogo_skill_revisions (
  id uuid primary key default gen_random_uuid(),
  scope_kind text not null,
  scope_id text not null,
  skill_id text not null check(skill_id ~ '^[a-z][a-z0-9]*(\.[a-z][a-z0-9_]*){1,3}$'),
  version text not null check(version ~ '^(0|[1-9][0-9]{0,7})\.(0|[1-9][0-9]{0,7})\.(0|[1-9][0-9]{0,7})$'),
  base_digest text not null check(base_digest ~ '^[0-9a-f]{64}$'),
  static_digest text not null check(static_digest ~ '^[0-9a-f]{64}$'),
  revision_digest text not null check(revision_digest ~ '^[0-9a-f]{64}$'),
  build_sha text not null check(build_sha ~ '^[0-9a-f]{40}$'),
  title text not null check(length(trim(title)) between 1 and 100),
  purpose text not null check(length(trim(purpose)) between 1 and 240),
  author_id text not null check(author_id ~ '^[A-Za-z0-9_:.@/-]{1,200}$'),
  evidence_refs text[] not null check(cardinality(evidence_refs) between 1 and 20),
  summary text not null check(length(trim(summary)) between 1 and 1000),
  expires_at timestamptz not null,
  created_at timestamptz not null default clock_timestamp(),
  behavior_profile text check(behavior_profile is null or (scope_kind='personal' and ((skill_id='calendar.exact.read' and behavior_profile='calendar_exact_v1') or (skill_id='email.exact.verify' and behavior_profile='gmail_verify_v1') or (skill_id='reminder.exact.read' and behavior_profile='reminder_exact_v1') or (skill_id='watcher.exact.status' and behavior_profile='watcher_status_v1')))),
  unique(scope_kind,scope_id,skill_id,version),
  unique(scope_kind,scope_id,skill_id,id),
  foreign key(scope_kind,scope_id) references public.gogo_governed_policies(scope_kind,scope_id) on delete restrict
);
create table public.gogo_skill_revision_receipts (
  revision_id uuid not null references public.gogo_skill_revisions(id) on delete restrict,
  review_kind text not null check(review_kind in ('test','security')),
  reviewer_id text not null check(reviewer_id ~ '^[A-Za-z0-9_:.@/-]{1,200}$'),
  receipt_ref text not null check(receipt_ref ~ '^[A-Za-z0-9_:.@/-]{1,200}$'),
  revision_digest text not null check(revision_digest ~ '^[0-9a-f]{64}$'),
  build_sha text not null check(build_sha ~ '^[0-9a-f]{40}$'),
  valid_until timestamptz not null,
  primary key(revision_id,review_kind)
);
create table public.gogo_skill_active (
  scope_kind text not null, scope_id text not null, skill_id text not null,
  revision_id uuid,
  generation bigint not null check(generation between 1 and 9007199254740991),
  active_digest text not null check(active_digest ~ '^[0-9a-f]{64}$'),
  build_sha text not null check(build_sha ~ '^[0-9a-f]{40}$'),
  changed_at timestamptz not null default clock_timestamp(),
  primary key(scope_kind,scope_id,skill_id),
  foreign key(scope_kind,scope_id) references public.gogo_governed_policies(scope_kind,scope_id) on delete restrict,
  foreign key(scope_kind,scope_id,skill_id,revision_id) references public.gogo_skill_revisions(scope_kind,scope_id,skill_id,id) on delete restrict
);
create table public.gogo_skill_review_events (
  id uuid primary key default gen_random_uuid(),
  scope_kind text not null, scope_id text not null, skill_id text not null,
  actor_id text not null, action text not null check(action in ('publish','rollback')),
  generation bigint not null, old_digest text not null, new_digest text not null,
  revision_id uuid, build_sha text not null,
  occurred_at timestamptz not null default clock_timestamp(),
  unique(scope_kind,scope_id,skill_id,generation)
);
alter table public.gogo_skill_revisions enable row level security;
alter table public.gogo_skill_revision_receipts enable row level security;
alter table public.gogo_skill_active enable row level security;
alter table public.gogo_skill_review_events enable row level security;
revoke all on public.gogo_skill_revisions,public.gogo_skill_revision_receipts,public.gogo_skill_active,public.gogo_skill_review_events from public,anon,authenticated,service_role;
grant select on public.gogo_skill_revisions,public.gogo_skill_revision_receipts to service_role;
grant select,insert,update on public.gogo_skill_active to service_role;
grant select,insert on public.gogo_skill_review_events to service_role;

-- Atomic version pointer and audit. The authenticated server checks scope
-- and reconstructs the complete definition digest from its static registry;
-- this RPC rechecks actor role, policy, CAS, and independent receipts.
create function public.gogo_change_skill_revision(
  p_scope_kind text,p_scope_id text,p_actor_id text,p_skill_id text,p_action text,
  p_revision_id uuid,p_expected_generation bigint,p_expected_digest text,p_static_digest text,p_build_sha text
) returns text language plpgsql security invoker set search_path='' as $$
declare
  pol public.gogo_governed_policies%rowtype;
  ptr public.gogo_skill_active%rowtype;
  rev public.gogo_skill_revisions%rowtype;
  t public.gogo_skill_revision_receipts%rowtype;
  s public.gogo_skill_revision_receipts%rowtype;
  role_value text;
  gen bigint:=0;
  digest text;
  new_digest text;
begin
  if p_scope_kind is null or p_scope_kind not in ('personal','workspace') or p_scope_id is null or
    p_actor_id is null or p_actor_id !~ '^-?[1-9][0-9]{0,18}$' or p_skill_id is null or p_skill_id !~ '^[a-z][a-z0-9]*(\.[a-z][a-z0-9_]*){1,3}$' or
    p_action is null or p_action not in ('publish','rollback') or p_expected_generation is null or p_expected_generation not between 0 and 9007199254740990 or
    p_expected_digest is null or p_expected_digest !~ '^[0-9a-f]{64}$' or p_static_digest is null or p_static_digest !~ '^[0-9a-f]{64}$' or
    p_build_sha is null or p_build_sha !~ '^[0-9a-f]{40}$' or ((p_action='publish') is distinct from (p_revision_id is not null)) then return 'invalid'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('skill:'||p_scope_kind||':'||p_scope_id||':'||p_skill_id,0));
  select * into pol from public.gogo_governed_policies where scope_kind=p_scope_kind and scope_id=p_scope_id for share;
  if not found or not pol.enabled or pol.valid_until<=clock_timestamp() then return 'unavailable'; end if;
  -- The member/active access rows are checked in the mutation transaction,
  -- not inferred from an earlier UI role or a model instruction.
  perform 1 from public.users where telegram_id::text=p_actor_id and access_status='active' for share;
  if not found then return 'forbidden'; end if;
  if p_scope_kind='personal' then
    if p_scope_id<>p_actor_id then return 'forbidden'; end if;
  else
    select role::text into role_value from public.workspace_members where workspace_id::text=p_scope_id and telegram_id::text=p_actor_id for share;
    if not found or role_value is null or role_value not in ('owner','admin') then return 'forbidden'; end if;
  end if;
  select * into ptr from public.gogo_skill_active where scope_kind=p_scope_kind and scope_id=p_scope_id and skill_id=p_skill_id for update;
  if found then gen:=ptr.generation; digest:=ptr.active_digest; else digest:=p_static_digest; end if;
  if gen<>p_expected_generation or digest<>p_expected_digest then return 'stale'; end if;
  if p_action='publish' then
    select * into rev from public.gogo_skill_revisions where id=p_revision_id and scope_kind=p_scope_kind and scope_id=p_scope_id and skill_id=p_skill_id;
    if not found or rev.expires_at<=clock_timestamp() or rev.author_id=p_actor_id or rev.base_digest<>digest or rev.static_digest<>p_static_digest or rev.build_sha<>p_build_sha then return 'unreviewed'; end if;
    if rev.behavior_profile is not null then
      perform 1 from public.user_consent_settings where telegram_id::text=p_actor_id and memory_enabled=true for share;
      if not found then return 'unreviewed'; end if;
    end if;
    select * into t from public.gogo_skill_revision_receipts where revision_id=rev.id and review_kind='test';
    if not found then return 'unreviewed'; end if;
    select * into s from public.gogo_skill_revision_receipts where revision_id=rev.id and review_kind='security';
    if not found then return 'unreviewed'; end if;
    if t.valid_until<=clock_timestamp() or s.valid_until<=clock_timestamp() or
      t.revision_digest<>rev.revision_digest or s.revision_digest<>rev.revision_digest or
      t.build_sha<>p_build_sha or s.build_sha<>p_build_sha or
      t.reviewer_id=s.reviewer_id or t.reviewer_id=rev.author_id or s.reviewer_id=rev.author_id or
      t.reviewer_id=p_actor_id or s.reviewer_id=p_actor_id or t.receipt_ref=s.receipt_ref then return 'unreviewed'; end if;
    new_digest:=rev.revision_digest;
  else
    -- A new deployment can invalidate a previously restored built-in digest.
    -- The same audited CAS restore operation may rebase that stale pointer,
    -- but must not create a fresh pointer or increment an unchanged pointer.
    if gen=0 or (ptr.revision_id is null and ptr.active_digest=p_static_digest and ptr.build_sha=p_build_sha) then return 'no_active_revision'; end if;
    new_digest:=p_static_digest;
  end if;
  insert into public.gogo_skill_active(scope_kind,scope_id,skill_id,revision_id,generation,active_digest,build_sha)
    values(p_scope_kind,p_scope_id,p_skill_id,p_revision_id,gen+1,new_digest,p_build_sha)
    on conflict(scope_kind,scope_id,skill_id) do update set revision_id=excluded.revision_id,generation=excluded.generation,
      active_digest=excluded.active_digest,build_sha=excluded.build_sha,changed_at=clock_timestamp();
  insert into public.gogo_skill_review_events(scope_kind,scope_id,skill_id,actor_id,action,generation,old_digest,new_digest,revision_id,build_sha)
    values(p_scope_kind,p_scope_id,p_skill_id,p_actor_id,p_action,gen+1,digest,new_digest,p_revision_id,p_build_sha);
  return 'changed';
end $$;
revoke all on function public.gogo_change_skill_revision(text,text,text,text,text,uuid,bigint,text,text,text) from public,anon,authenticated,service_role;
grant execute on function public.gogo_change_skill_revision(text,text,text,text,text,uuid,bigint,text,text,text) to service_role;

-- Privacy-preserving quarantine audit only. The rejected directive and its
-- source content are deliberately NOT copied into a new memory store. Retain
-- no raw text, content hash, URL, external message ID or inferred facts.
create table public.gogo_memory_block_events (
  id uuid primary key default gen_random_uuid(),
  scope_kind text not null, scope_id text not null,
  origin text not null check(origin in ('model','email','web','document','tool')),
  reason text not null check(reason in ('untrusted_directive','secret_rejected','missing_authority')),
  created_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null default (clock_timestamp()+interval '7 days'),
  foreign key(scope_kind,scope_id) references public.gogo_governed_policies(scope_kind,scope_id) on delete restrict
);
create index gogo_memory_block_scope_idx on public.gogo_memory_block_events(scope_kind,scope_id,created_at);
alter table public.gogo_memory_block_events enable row level security;
revoke all on public.gogo_memory_block_events from public,anon,authenticated,service_role;
grant select,insert,delete on public.gogo_memory_block_events to service_role;
-- This intake accepts only classified reason codes and the resolved scope,
-- never model-provided text, a content digest or a candidate to auto-promote.
create function public.gogo_record_memory_block_event(p_scope_kind text,p_scope_id text,p_actor_id text,p_origin text,p_reason text)
returns boolean language plpgsql security invoker set search_path='' as $$
declare pol public.gogo_governed_policies%rowtype;
begin
  if p_scope_kind is null or p_scope_kind not in ('personal','workspace') or p_scope_id is null or
    p_actor_id is null or p_actor_id !~ '^-?[1-9][0-9]{0,18}$' or
    p_origin is null or p_origin not in ('model','email','web','document','tool') or
    p_reason is null or p_reason not in ('untrusted_directive','secret_rejected','missing_authority') then return false; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('memory-audit:'||p_scope_kind||':'||p_scope_id,0));
  select * into pol from public.gogo_governed_policies where scope_kind=p_scope_kind and scope_id=p_scope_id for share;
  if not found or not pol.enabled or pol.valid_until<=clock_timestamp() then return false; end if;
  perform 1 from public.users where telegram_id::text=p_actor_id and access_status='active' for share;
  if not found then return false; end if;
  if p_scope_kind='personal' then
    if p_scope_id<>p_actor_id then return false; end if;
    perform 1 from public.user_consent_settings where telegram_id::text=p_actor_id and memory_enabled=true for share;
    if not found then return false; end if;
  else
    perform 1 from public.workspace_members where workspace_id::text=p_scope_id and telegram_id::text=p_actor_id and role::text in ('owner','admin','member') for share;
    if not found then return false; end if;
  end if;
  delete from public.gogo_memory_block_events where scope_kind=p_scope_kind and scope_id=p_scope_id and expires_at<=clock_timestamp();
  insert into public.gogo_memory_block_events(scope_kind,scope_id,origin,reason)
    values(p_scope_kind,p_scope_id,p_origin,p_reason);
  delete from public.gogo_memory_block_events where id in (
    select id from public.gogo_memory_block_events where scope_kind=p_scope_kind and scope_id=p_scope_id
    order by created_at desc,id desc offset 100
  );
  return true;
end $$;
revoke all on function public.gogo_record_memory_block_event(text,text,text,text,text) from public,anon,authenticated,service_role;
grant execute on function public.gogo_record_memory_block_event(text,text,text,text,text) to service_role;
-- Read the actual ledger totals without exposing prompts, identities of team
-- members, run IDs or provider receipts. Values are exact decimal strings.
create function public.gogo_read_scope_budget(p_scope_kind text,p_scope_id text,p_actor_id text)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  pol public.gogo_governed_policies%rowtype;
  m date;
  t record;
  unresolved bigint;
  held numeric;
  blocks bigint;
begin
  if p_scope_kind is null or p_scope_kind not in ('personal','workspace') or p_scope_id is null or
    p_actor_id is null or p_actor_id !~ '^-?[1-9][0-9]{0,18}$' then return null; end if;
  perform 1 from public.users where telegram_id::text=p_actor_id and access_status='active' for share;
  if not found then return null; end if;
  if p_scope_kind='personal' then
    if p_scope_id<>p_actor_id then return null; end if;
  else
    perform 1 from public.workspace_members where workspace_id::text=p_scope_id and telegram_id::text=p_actor_id and role::text in ('owner','admin') for share;
    if not found then return null; end if;
  end if;
  select * into pol from public.gogo_governed_policies where scope_kind=p_scope_kind and scope_id=p_scope_id;
  if not found then return null; end if;
  m:=date_trunc('month',clock_timestamp() at time zone 'Asia/Kolkata')::date;
  select coalesce(sum(charged_cost_micros),0) as cost,coalesce(sum(charged_tokens),0) as tokens,
    coalesce(sum(model_calls),0) as models,coalesce(sum(tool_calls),0) as tools,coalesce(bool_or(overrun),false) as breached
    into t from public.gogo_governed_runs where scope_kind=p_scope_kind and scope_id=p_scope_id and period_start=m;
  select count(*),coalesce(sum(a.reserved_cost_micros),0) into unresolved,held
    from public.gogo_governed_attempts a join public.gogo_governed_runs r using(scope_kind,scope_id,run_id)
    where a.scope_kind=p_scope_kind and a.scope_id=p_scope_id and (a.state='unknown' or (a.state='reserved' and r.deadline_at<=clock_timestamp()));
  select count(*) into blocks from public.gogo_memory_block_events where scope_kind=p_scope_kind and scope_id=p_scope_id and expires_at>clock_timestamp();
  return jsonb_build_object('periodStart',m::text,'costMicros',t.cost::text,'costLimitMicros',pol.month_cost_micros::text,
    'tokens',t.tokens::text,'tokenLimit',pol.month_tokens::text,'modelCalls',t.models::text,'modelCallLimit',pol.month_model_calls::text,
    'toolCalls',t.tools::text,'toolCallLimit',pol.month_tool_calls::text,'unresolved',unresolved::text,'unresolvedCostMicros',held::text,
    'recentMemoryBlocks',blocks::text,'enabled',pol.enabled and pol.valid_until>clock_timestamp(),'overrun',t.breached);
end $$;
revoke all on function public.gogo_read_scope_budget(text,text,text) from public,anon,authenticated,service_role;
grant execute on function public.gogo_read_scope_budget(text,text,text) to service_role;

-- Retention runs even after the execution canary is disabled. Bounded batches
-- delete expired reason-only audit rows, never current memory or budget data.
create index gogo_memory_block_expiry_idx on public.gogo_memory_block_events(expires_at);
create function public.gogo_prune_memory_block_events()
returns integer language plpgsql security invoker set search_path='' as $$
declare removed integer;
begin
  delete from public.gogo_memory_block_events where id in (
    select id from public.gogo_memory_block_events where expires_at<=clock_timestamp() order by expires_at,id limit 5000
  );
  get diagnostics removed=row_count;
  return removed;
end $$;
revoke all on function public.gogo_prune_memory_block_events() from public,anon,authenticated,service_role;
grant execute on function public.gogo_prune_memory_block_events() to service_role;
-- Automatic proposal generation reads only the internal evidence ledger, never
-- copies prompts, corrections, provider IDs or message content into a new store.
-- Proposal rows cannot publish themselves or manufacture independent receipts.
create table public.gogo_skill_learning_candidates (
  id uuid primary key default gen_random_uuid(),
  scope_kind text not null check(scope_kind='personal'),
  scope_id text not null,
  skill_id text not null check(skill_id in ('calendar.exact.read','email.exact.verify','reminder.exact.read','watcher.exact.status')),
  build_sha text not null check(build_sha ~ '^[0-9a-f]{40}$'),
  positive_count integer not null check(positive_count>=2),
  negative_count integer not null check(negative_count>=2),
  evidence_ids text[] not null check(cardinality(evidence_ids) between 4 and 20),
  reason_code text not null default 'verified_recovery_pattern' check(reason_code='verified_recovery_pattern'),
  created_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null default(clock_timestamp()+interval '30 days'),
  unique(scope_kind,scope_id,skill_id,build_sha),
  foreign key(scope_kind,scope_id) references public.gogo_governed_policies(scope_kind,scope_id) on delete restrict
);
alter table public.gogo_skill_learning_candidates enable row level security;
revoke all on public.gogo_skill_learning_candidates from public,anon,authenticated,service_role;
grant select,insert,delete on public.gogo_skill_learning_candidates to service_role;
create index gogo_skill_learning_expiry_idx on public.gogo_skill_learning_candidates(expires_at);

create function public.gogo_propose_skill_learning(p_owner text,p_skill_id text,p_build_sha text)
returns text language plpgsql security invoker set search_path='' as $$
declare
  handler text;
  source_kind text;
  positives integer;
  negatives integer;
  refs text[];
begin
  if p_owner is null or p_owner !~ '^-?[1-9][0-9]{0,18}$' or p_build_sha is null or p_build_sha !~ '^[0-9a-f]{40}$' then return 'unavailable'; end if;
  case p_skill_id
    when 'calendar.exact.read' then handler:='calendar-named-read'; source_kind:='google_calendar';
    when 'email.exact.verify' then handler:='gmail-verification'; source_kind:='gmail';
    when 'reminder.exact.read' then handler:='reminder-query'; source_kind:='canonical_reminders';
    when 'watcher.exact.status' then handler:='watcher-status'; source_kind:='canonical_watchers';
    else return 'unavailable';
  end case;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('skill-learning:'||p_owner||':'||p_skill_id,0));
  perform 1 from public.gogo_governed_policies where scope_kind='personal' and scope_id=p_owner and enabled and valid_until>clock_timestamp() for share;
  if not found then return 'unavailable'; end if;
  perform 1 from public.users where telegram_id::text=p_owner and access_status='active' for share;
  if not found then return 'unavailable'; end if;
  perform 1 from public.user_consent_settings where telegram_id::text=p_owner and memory_enabled=true for share;
  if not found then return 'unavailable'; end if;
  delete from public.gogo_skill_learning_candidates where scope_kind='personal' and scope_id=p_owner and expires_at<=clock_timestamp();
  if exists(select 1 from public.gogo_skill_learning_candidates where scope_kind='personal' and scope_id=p_owner and skill_id=p_skill_id and build_sha=p_build_sha) then return 'existing'; end if;
  -- Latest substantive result for each distinct decision. A generic success,
  -- missing decision identity or unverified boolean is not positive evidence.
  with recent as (
    select id::text as ref,created_at,metadata_json->>'decision_id' as decision,
      metadata_json->>'outcome' as outcome,metadata_json->>'verification_source' as proof,
      metadata_json->>'verified' as verified,metadata_json->>'object_ref' as object_ref
    from public.agent_activity
    where telegram_id::text=p_owner and event_type='decision_learning' and created_at>clock_timestamp()-interval '30 days'
      and metadata_json->>'schema'='same-brain-v2' and metadata_json->>'handler'=handler
      and coalesce(metadata_json->>'decision_id','')~'^[A-Za-z0-9_:.@/-]{1,180}$'
      and metadata_json->>'outcome' in ('verified_success','corrected','failed','unknown','blocked','clarified')
    order by created_at desc,id desc limit 200
  ), distinct_decisions as (
    select distinct on(decision) * from recent order by decision,created_at desc,ref desc
  ), classified as (
    select ref,created_at,case when outcome='verified_success' and verified='true' and proof=source_kind and coalesce(object_ref,'')<>'' then 'positive'
      when outcome in ('corrected','failed','unknown','clarified') then 'negative' else null end as category
    from distinct_decisions
  ), capped as (
    select *,row_number() over(partition by category order by created_at desc,ref desc) as n from classified where category is not null
  )
  select count(*) filter(where category='positive')::integer,count(*) filter(where category='negative')::integer,
    array_agg(ref order by category,n) into positives,negatives,refs from capped where n<=10;
  if positives<2 or negatives<2 then return 'insufficient'; end if;
  insert into public.gogo_skill_learning_candidates(scope_kind,scope_id,skill_id,build_sha,positive_count,negative_count,evidence_ids)
    values('personal',p_owner,p_skill_id,p_build_sha,positives,negatives,refs)
    on conflict(scope_kind,scope_id,skill_id,build_sha) do nothing;
  if not found then return 'existing'; end if;
  return 'created';
end $$;
revoke all on function public.gogo_propose_skill_learning(text,text,text) from public,anon,authenticated,service_role;
grant execute on function public.gogo_propose_skill_learning(text,text,text) to service_role;

create function public.gogo_prune_skill_learning_candidates()
returns integer language plpgsql security invoker set search_path='' as $$
declare removed integer;
begin
  delete from public.gogo_skill_learning_candidates where id in (
    select c.id from public.gogo_skill_learning_candidates c where c.expires_at<=clock_timestamp()
      or not exists(select 1 from public.user_consent_settings u where u.telegram_id::text=c.scope_id and u.memory_enabled=true)
    order by c.expires_at,c.id limit 5000
  );
  get diagnostics removed=row_count;
  return removed;
end $$;
revoke all on function public.gogo_prune_skill_learning_candidates() from public,anon,authenticated,service_role;
grant execute on function public.gogo_prune_skill_learning_candidates() to service_role;
-- Provenance follows the existing fact row (including its deletion). Never
-- duplicate fact text in a new memory store or invent sources for legacy rows.
alter table if exists public.memories add column if not exists gogo_provenance jsonb
  check(gogo_provenance is null or (
    jsonb_typeof(gogo_provenance)='object' and
    gogo_provenance->>'origin'='authenticated_literal' and
    gogo_provenance->>'surface' in ('whatsapp','dashboard') and
    gogo_provenance->>'explicit_save'='true' and
    jsonb_typeof(gogo_provenance->'observed_at')='string' and
    (gogo_provenance - 'origin' - 'surface' - 'explicit_save' - 'observed_at')='{}'::jsonb
  ));
-- Independently verified fixed upper bound for each native connector read or
-- refresh. Zero is permitted only as an explicit current operator price row;
-- an absent/expired row is never inferred to be free.
create table public.gogo_governed_connector_prices (
  operation text primary key check(operation in ('google.calendar.refresh','google.calendar.read','google.calendar.move','google.calendar.delete','google.calendar.booking.create','google.calendar.create','google.workspace.refresh','google.gmail.read','google.gmail.send','google.drive.read','google.contacts.read','bolna.call.v1','bolna.execution.read.v1','whatsapp.twilio.outcome.send','whatsapp.meta.outcome.send','whatsapp.meta.outcome.template','whatsapp.twilio.outcome.template','whatsapp.twilio.watch.send','whatsapp.meta.watch.send','whatsapp.twilio.reminder.send','whatsapp.meta.reminder.send','whatsapp.twilio.reminder.template','whatsapp.meta.reminder.template','whatsapp.twilio.followup.template','whatsapp.meta.followup.template','whatsapp.twilio.briefing.template','whatsapp.meta.briefing.template','whatsapp.twilio.pulse.template','whatsapp.meta.pulse.template','whatsapp.twilio.reengage.template','whatsapp.meta.reengage.template','swiggy.instamart.checkout.read','swiggy.instamart.order.read','browserbase.control.read','browserbase.context.create','browserbase.session.standard','browserbase.session.extended')),
  max_cost_micros bigint not null check(max_cost_micros between 0 and 9007199254740991),
  valid_until timestamptz not null,
  verified_source text not null check(length(trim(verified_source)) between 1 and 300)
);
alter table public.gogo_governed_connector_prices enable row level security;
revoke all on public.gogo_governed_connector_prices from public,anon,authenticated,service_role;
grant select on public.gogo_governed_connector_prices to service_role;
-- Materialization uses only the database's scoped evidence row. The narrow
-- definer grants no direct INSERT privilege on reviewed revisions, receipts,
-- or pointers. Inputs are treated as candidate metadata, never as authority.
create index gogo_recovery_proposal_per_build on public.gogo_skill_revisions(scope_kind,scope_id,skill_id,build_sha,expires_at) where behavior_profile is not null;
create function public.gogo_materialize_recovery_revision(p_owner text,p_skill_id text,p_build_sha text,p_version text,p_static_digest text,p_revision_digest text,p_title text,p_purpose text)
returns text language plpgsql security definer set search_path='' as $$
declare c public.gogo_skill_learning_candidates%rowtype; profile text;
begin
  if p_owner is null or p_owner !~ '^-?[1-9][0-9]{0,18}$' or p_build_sha is null or p_build_sha !~ '^[0-9a-f]{40}$' or p_version is null or p_version !~ '^(0|[1-9][0-9]{0,7})\.(0|[1-9][0-9]{0,7})\.(0|[1-9][0-9]{0,7})$' or p_static_digest is null or p_static_digest !~ '^[0-9a-f]{64}$' or p_revision_digest is null or p_revision_digest !~ '^[0-9a-f]{64}$' or p_static_digest=p_revision_digest or p_title is null or p_purpose is null or length(trim(p_title)) not between 1 and 100 or length(trim(p_purpose)) not between 1 and 240 then return 'unavailable'; end if;
  case p_skill_id
    when 'calendar.exact.read' then profile:='calendar_exact_v1';
    when 'email.exact.verify' then profile:='gmail_verify_v1';
    when 'reminder.exact.read' then profile:='reminder_exact_v1';
    when 'watcher.exact.status' then profile:='watcher_status_v1';
    else return 'unavailable';
  end case;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('skill:personal:'||p_owner||':'||p_skill_id,0));
  perform 1 from public.gogo_governed_policies where scope_kind='personal' and scope_id=p_owner and enabled and valid_until>clock_timestamp() for share;
  if not found then return 'unavailable'; end if;
  perform 1 from public.users where telegram_id::text=p_owner and access_status='active' for share;
  if not found then return 'unavailable'; end if;
  perform 1 from public.user_consent_settings where telegram_id::text=p_owner and memory_enabled=true for share;
  if not found then return 'unavailable'; end if;
  select * into c from public.gogo_skill_learning_candidates where scope_kind='personal' and scope_id=p_owner and skill_id=p_skill_id and build_sha=p_build_sha and expires_at>clock_timestamp() for share;
  if not found then return 'unavailable'; end if;
  if cardinality(c.evidence_ids) not between 4 and 20 or exists(
    select 1 from unnest(c.evidence_ids) as evidence(ref)
    where ref is null or ref !~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
  ) or (select count(distinct ref) from unnest(c.evidence_ids) as evidence(ref))<>cardinality(c.evidence_ids) then return 'unavailable'; end if;
  if (select count(distinct a.id) from public.agent_activity a
      where a.id::text=any(c.evidence_ids) and a.telegram_id::text=p_owner and a.event_type='decision_learning'
      and a.created_at>clock_timestamp()-interval '30 days' and a.metadata_json->>'schema'='same-brain-v2'
      and a.metadata_json->>'handler'=case p_skill_id when 'calendar.exact.read' then 'calendar-named-read'
        when 'email.exact.verify' then 'gmail-verification' when 'reminder.exact.read' then 'reminder-query' else 'watcher-status' end
    )<>cardinality(c.evidence_ids) then return 'unavailable'; end if;
  if exists(select 1 from public.gogo_skill_active where scope_kind='personal' and scope_id=p_owner and skill_id=p_skill_id and (revision_id is not null or active_digest<>p_static_digest)) then return 'stale'; end if;
  if exists(select 1 from public.gogo_skill_revisions where scope_kind='personal' and scope_id=p_owner and skill_id=p_skill_id and build_sha=p_build_sha and behavior_profile is not null and expires_at>clock_timestamp()) then return 'existing'; end if;
  insert into public.gogo_skill_revisions(scope_kind,scope_id,skill_id,version,base_digest,static_digest,revision_digest,build_sha,title,purpose,author_id,evidence_refs,summary,expires_at,behavior_profile)
    values('personal',p_owner,p_skill_id,p_version,p_static_digest,p_static_digest,p_revision_digest,p_build_sha,p_title,p_purpose,'agent:hachi-learning',c.evidence_ids,'Evidence-backed proposal for the code-owned read recovery profile. Independent test and security receipts and explicit owner publication are required.',c.expires_at,profile)
    on conflict do nothing;
  if not found then return 'existing'; end if;
  return 'proposed';
end $$;
revoke all on function public.gogo_materialize_recovery_revision(text,text,text,text,text,text,text,text) from public,anon,authenticated;
grant execute on function public.gogo_materialize_recovery_revision(text,text,text,text,text,text,text,text) to service_role;
-- Operator review of a pre-provisioned, bounded Bolna agent. Do not seed
-- a profile or assume its maximum duration or price from an API name.
create table public.gogo_governed_voice_profiles (
  profile_id text primary key check(profile_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  kind text not null check(kind in ('table','general')),
  language text not null check(language in ('English','Hindi','Kannada','Tamil','Telugu')),
  max_seconds integer not null check(max_seconds between 1 and 180),
  max_cost_micros bigint not null check(max_cost_micros between 1 and 9007199254740991),
  valid_until timestamptz not null,
  verified_source text not null check(length(trim(verified_source)) between 1 and 300)
);
alter table public.gogo_governed_voice_profiles enable row level security;
revoke all on public.gogo_governed_voice_profiles from public,anon,authenticated,service_role;
grant select on public.gogo_governed_voice_profiles to service_role;
-- A workspace-only internal incident review queue. This is not a POS or
-- payment integration; neither staging nor confirming contacts a provider.
create table public.gogo_workspace_incidents (
  id uuid primary key default gen_random_uuid(),
  scope_kind text not null default 'workspace' check(scope_kind='workspace'),
  scope_id text not null,
  order_id text not null check(order_id ~ '^[A-Za-z0-9_.:-]{1,100}$'),
  outlet_id text not null,
  source text not null check(source in ('flipkart','ondc')),
  reason text not null check(reason in ('out_of_stock','no_response','rider_unavailable','customer','unknown')),
  source_updated_at timestamptz not null,
  recent_cancellations bigint not null check(recent_cancellations>=0),
  state text not null default 'proposed' check(state in ('proposed','open','expired','stale')),
  proposed_by text not null,
  approved_by text,
  proposed_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null default(clock_timestamp()+interval '30 minutes'),
  approved_at timestamptz,
  check((state='open' and approved_by is not null and approved_by<>proposed_by and approved_at is not null) or
    (state<>'open' and approved_by is null and approved_at is null)),
  foreign key(scope_kind,scope_id) references public.gogo_governed_policies(scope_kind,scope_id) on delete restrict
);
create unique index gogo_workspace_incidents_active_order on public.gogo_workspace_incidents(scope_id,order_id) where state in ('proposed','open');
alter table public.gogo_workspace_incidents enable row level security;
revoke all on public.gogo_workspace_incidents from public,anon,authenticated,service_role;
grant select,insert,update on public.gogo_workspace_incidents to service_role;

create function public.gogo_workspace_incident_action(p_scope_id text,p_actor_id text,p_action text,p_ref text)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  actor_role text;
  proposer_role text;
  incident public.gogo_workspace_incidents%rowtype;
  observed record;
  result jsonb;
  recent_count bigint;
begin
  if p_scope_id is null or p_scope_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' or
    p_actor_id is null or p_actor_id !~ '^-?[1-9][0-9]{0,18}$' or
    p_action is null or p_action not in ('stage','approve','list') then return jsonb_build_object('state','unavailable'); end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('workspace-incident:'||p_scope_id,0));
  perform 1 from public.gogo_governed_policies where scope_kind='workspace' and scope_id=p_scope_id and enabled and valid_until>clock_timestamp() for share;
  if not found then return jsonb_build_object('state','unavailable'); end if;
  perform 1 from public.users where telegram_id::text=p_actor_id and access_status='active' for share;
  if not found then return jsonb_build_object('state','unavailable'); end if;
  select role::text into actor_role from public.workspace_members where workspace_id::text=p_scope_id and telegram_id::text=p_actor_id for share;
  if not found or actor_role not in ('owner','admin','member','viewer') then return jsonb_build_object('state','unavailable'); end if;
  perform 1 from public.workspaces where id::text=p_scope_id and pilot_read_only=true for share;
  if not found then return jsonb_build_object('state','unavailable'); end if;
  if p_action='list' then
    select coalesce(jsonb_agg(jsonb_build_object('id',i.id,'orderId',i.order_id,'state',i.state,'reason',i.reason,
      'observedAt',i.source_updated_at,'expiresAt',i.expires_at,'approvedAt',i.approved_at) order by i.proposed_at desc),'[]'::jsonb)
      into result from (select * from public.gogo_workspace_incidents
        where scope_id=p_scope_id and (state='open' or (state='proposed' and expires_at>clock_timestamp() and actor_role<>'viewer'))
        order by proposed_at desc limit 51) i;
    return jsonb_build_object('state','listed','items',result);
  end if;
  if p_action='stage' then
    if actor_role='viewer' or p_ref is null or p_ref !~ '^[A-Za-z0-9_.:-]{1,100}$' then return jsonb_build_object('state','unavailable'); end if;
    -- Exact tenant-owned cancelled record, no customer names, items or amount.
    select o.id,o.outlet_id,o.source,o.state,coalesce(o.cancel_reason,'unknown') as reason,o.updated_at
      into observed from public.merchant_orders o join public.merchant_outlets l on l.id=o.outlet_id
      where l.workspace_id::text=p_scope_id and o.id=p_ref and o.state='cancelled' for share of o,l;
    if not found or observed.updated_at is null then return jsonb_build_object('state','unavailable'); end if;
    update public.gogo_workspace_incidents set state='expired'
      where scope_id=p_scope_id and order_id=p_ref and state='proposed' and expires_at<=clock_timestamp();
    update public.gogo_workspace_incidents set state='stale'
      where scope_id=p_scope_id and order_id=p_ref and state='proposed' and
        (source_updated_at<>observed.updated_at or outlet_id<>observed.outlet_id or source<>observed.source or reason<>observed.reason);
    select * into incident from public.gogo_workspace_incidents where scope_id=p_scope_id and order_id=p_ref and state in ('proposed','open');
    if not found then
      select count(*) into recent_count from public.merchant_orders o join public.merchant_outlets l on l.id=o.outlet_id
        where l.workspace_id::text=p_scope_id and o.outlet_id=observed.outlet_id and o.state='cancelled' and o.created_at>=clock_timestamp()-interval '7 days';
      insert into public.gogo_workspace_incidents(scope_id,order_id,outlet_id,source,reason,source_updated_at,recent_cancellations,proposed_by)
        values(p_scope_id,observed.id,observed.outlet_id,observed.source,observed.reason,observed.updated_at,recent_count,p_actor_id)
        returning * into incident;
    end if;
  else
    if actor_role not in ('owner','admin') or p_ref is null or p_ref !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then return jsonb_build_object('state','unavailable'); end if;
    select * into incident from public.gogo_workspace_incidents where scope_id=p_scope_id and id=p_ref::uuid for update;
    if not found or incident.proposed_by=p_actor_id then return jsonb_build_object('state','unavailable'); end if;
    if incident.state='open' then
      return jsonb_build_object('state','open','id',incident.id,'orderId',incident.order_id,'approvedAt',incident.approved_at);
    end if;
    if incident.state<>'proposed' or incident.expires_at<=clock_timestamp() then return jsonb_build_object('state','expired'); end if;
    perform 1 from public.users where telegram_id::text=incident.proposed_by and access_status='active' for share;
    if not found then return jsonb_build_object('state','unavailable'); end if;
    select role::text into proposer_role from public.workspace_members where workspace_id::text=p_scope_id and telegram_id::text=incident.proposed_by for share;
    if not found or proposer_role not in ('owner','admin','member') then return jsonb_build_object('state','unavailable'); end if;
    perform 1 from public.merchant_orders o join public.merchant_outlets l on l.id=o.outlet_id
      where l.workspace_id::text=p_scope_id and o.id=incident.order_id and o.outlet_id=incident.outlet_id
        and o.state='cancelled' and o.source=incident.source and coalesce(o.cancel_reason,'unknown')=incident.reason and o.updated_at=incident.source_updated_at for share of o,l;
    if not found then
      update public.gogo_workspace_incidents set state='stale' where scope_id=p_scope_id and id=incident.id and state='proposed';
      return jsonb_build_object('state','stale');
    end if;
    update public.gogo_workspace_incidents set state='open',approved_by=p_actor_id,approved_at=clock_timestamp()
      where scope_id=p_scope_id and id=incident.id and state='proposed' returning * into incident;
    if not found then return jsonb_build_object('state','unavailable'); end if;
  end if;
  return jsonb_build_object('state',incident.state,'id',incident.id,'orderId',incident.order_id,'outletId',incident.outlet_id,'source',incident.source,
    'reason',incident.reason,'observedAt',incident.source_updated_at,'recentCancellations',incident.recent_cancellations::text,
    'expiresAt',incident.expires_at,'approvedAt',incident.approved_at);
end $$;
revoke all on function public.gogo_workspace_incident_action(text,text,text,text) from public,anon,authenticated,service_role;
grant execute on function public.gogo_workspace_incident_action(text,text,text,text) to service_role;
create table public.gogo_workspace_sops (
  id uuid primary key default gen_random_uuid(),
  scope_kind text not null default 'workspace' check(scope_kind='workspace'),
  scope_id text not null,
  department_id text,
  slug text not null check(slug ~ '^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$'),
  effective_on date not null check(effective_on >= date '2000-01-01' and effective_on <= date '9999-12-31'),
  source_label text not null check(length(trim(source_label)) between 1 and 160),
  content text not null check(length(trim(content)) between 1 and 2000),
  proposer text not null,
  proposed_at timestamptz not null default clock_timestamp(),
  publisher text check(publisher<>proposer),
  published_at timestamptz,
  revoked_at timestamptz,
  revoked_by text,
  check((revoked_at is null)=(revoked_by is null)),
  check(revoked_at is null or published_at is not null),
  check((publisher is null)=(published_at is null)),
  unique nulls not distinct(scope_id,department_id,slug,effective_on),
  foreign key(scope_kind,scope_id) references public.gogo_governed_policies(scope_kind,scope_id) on delete restrict,
  foreign key(scope_id,department_id) references public.gogo_governed_departments(scope_id,department_id) on delete restrict
);
alter table public.gogo_workspace_sops enable row level security;
revoke all on public.gogo_workspace_sops from public,anon,authenticated,service_role;
grant select,insert on public.gogo_workspace_sops to service_role;
grant update(publisher,published_at,revoked_at,revoked_by) on public.gogo_workspace_sops to service_role;

create function public.gogo_workspace_sop_action(p_scope text,p_actor text,p_action text,p_slug text,p_date date,p_id uuid,p_source text,p_content text)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  actor_role text;
  requires_department boolean;
  actor_department text;
  revision public.gogo_workspace_sops%rowtype;
begin
  if p_scope is null or p_scope !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' or
    p_actor is null or p_actor !~ '^-?[1-9][0-9]{0,18}$' or
    p_action is null or p_action not in ('propose','publish','read','review','revoke') then
    return jsonb_build_object('state','unavailable');
  end if;
  select require_actor_policy into requires_department from public.gogo_governed_policies
    where scope_kind='workspace' and scope_id=p_scope and enabled and valid_until>clock_timestamp() for share;
  if not found then return jsonb_build_object('state','unavailable'); end if;
  perform 1 from public.users where telegram_id::text=p_actor and access_status='active' for share;
  if not found then return jsonb_build_object('state','unavailable'); end if;
  select role::text into actor_role from public.workspace_members where workspace_id::text=p_scope and telegram_id::text=p_actor for share;
  if not found or actor_role not in ('owner','admin','member','viewer') then return jsonb_build_object('state','unavailable'); end if;
  perform 1 from public.workspaces where id::text=p_scope and pilot_read_only=true for share;
  if not found then return jsonb_build_object('state','unavailable'); end if;

  if requires_department then
    select a.department_id into actor_department
      from public.gogo_governed_workspace_actors a
      join public.gogo_governed_departments d on d.scope_id=a.scope_id and d.department_id=a.department_id
      where a.scope_id=p_scope and a.actor_id=p_actor and a.enabled and a.valid_until>clock_timestamp()
        and d.enabled and d.valid_until>clock_timestamp() for share of a,d;
    if not found then return jsonb_build_object('state','unavailable'); end if;
  end if;

  if p_action='propose' then
    if actor_role='viewer' or p_slug is null or p_slug !~ '^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$' or
       p_date is null or p_date not between date '2000-01-01' and date '9999-12-31' or
       p_source is null or length(trim(p_source)) not between 1 and 160 or p_source ~ '[[:cntrl:]]' or
       p_content is null or length(trim(p_content)) not between 1 and 2000 or
       translate(p_content,chr(9)||chr(10)||chr(13),'') ~ '[[:cntrl:]]' then
      return jsonb_build_object('state','unavailable');
    end if;
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('workspace-sop:'||p_scope,0));
    select * into revision from public.gogo_workspace_sops where scope_id=p_scope and department_id is not distinct from actor_department and slug=p_slug and effective_on=p_date;
    if found then
      if revision.proposer=p_actor and revision.source_label=p_source and revision.content=p_content and revision.publisher is null then
        return jsonb_build_object('state','proposed','id',revision.id);
      end if;
      return jsonb_build_object('state','unavailable');
    end if;
    if (select count(*) from public.gogo_workspace_sops where scope_id=p_scope and publisher is null)>=100 then
      return jsonb_build_object('state','unavailable');
    end if;
    insert into public.gogo_workspace_sops(scope_id,department_id,slug,effective_on,source_label,content,proposer)
      values(p_scope,actor_department,p_slug,p_date,p_source,p_content,p_actor) returning * into revision;
    return jsonb_build_object('state','proposed','id',revision.id);
  end if;

  if p_action='read' then
    select * into revision from public.gogo_workspace_sops where scope_id=p_scope and department_id is not distinct from actor_department and slug=p_slug and publisher is not null and
      effective_on<=coalesce(p_date,(clock_timestamp() at time zone 'Asia/Kolkata')::date)
      order by effective_on desc limit 1;
  else
    if actor_role not in ('owner','admin') then return jsonb_build_object('state','unavailable'); end if;
    select * into revision from public.gogo_workspace_sops where scope_id=p_scope and department_id is not distinct from actor_department and id=p_id;
  end if;
  if revision.id is null then return jsonb_build_object('state','unavailable'); end if;

  if p_action='revoke' then
    if revision.publisher is null then return jsonb_build_object('state','unavailable'); end if;
    if revision.revoked_at is null then
      update public.gogo_workspace_sops set revoked_at=clock_timestamp(),revoked_by=p_actor
        where scope_id=p_scope and id=revision.id and published_at is not null and revoked_at is null;
    end if;
    return jsonb_build_object('state','revoked','id',revision.id);
  end if;
  -- A revoked latest revision closes the effective-date range it occupied.
  if revision.revoked_at is not null then return jsonb_build_object('state','unavailable'); end if;

  if p_action='publish' then
    if revision.proposer=p_actor then return jsonb_build_object('state','unavailable'); end if;
    perform 1 from public.users where telegram_id::text=revision.proposer and access_status='active' for share;
    if not found then return jsonb_build_object('state','unavailable'); end if;
    perform 1 from public.workspace_members where workspace_id::text=p_scope and telegram_id::text=revision.proposer and
      role::text in ('owner','admin','member') for share;
    if not found then return jsonb_build_object('state','unavailable'); end if;
    if requires_department then
      perform 1 from public.gogo_governed_workspace_actors
        where scope_id=p_scope and actor_id=revision.proposer and department_id=actor_department
          and enabled and valid_until>clock_timestamp() for share;
      if not found then return jsonb_build_object('state','unavailable'); end if;
    end if;
    update public.gogo_workspace_sops set publisher=p_actor,published_at=clock_timestamp()
      where scope_id=p_scope and id=revision.id and publisher is null returning * into revision;
    if not found then return jsonb_build_object('state','unavailable'); end if;
    return jsonb_build_object('state','published','slug',revision.slug,'effective',revision.effective_on,'department',revision.department_id);
  end if;
  return jsonb_build_object('state',p_action,'id',revision.id,'slug',revision.slug,'effective',revision.effective_on,
    'source',revision.source_label,'content',revision.content,'department',revision.department_id);
end $$;
revoke all on function public.gogo_workspace_sop_action(text,text,text,text,date,uuid,text,text) from public,anon,authenticated,service_role;
grant execute on function public.gogo_workspace_sop_action(text,text,text,text,date,uuid,text,text) to service_role;

commit;
