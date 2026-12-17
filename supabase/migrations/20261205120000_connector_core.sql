-- Connector core (5 Dec, owner: Composio integration open to every tool, Gmail first).
-- DO NOT RUN WITHOUT OWNER APPROVAL. Project: qenhjcooyecmatwducpu.
-- Three tables shared by every connected tool. Code treats a missing table as "nothing connected", so deploying
-- code before this migration is safe. No message bodies, subjects or addresses are stored here: ids only.
-- telegram_id is text (WhatsApp ids are 64-bit), as in gmail_accounts.
-- Rollback: 20261205120000_connector_core.rollback.sql (drops only these three tables).
begin;
set local lock_timeout = '5s';

-- One row per trigger AskGogo created for a person's connected account. This row, not the webhook payload,
-- decides whose event a delivery is.
create table if not exists public.connector_triggers (
  id uuid primary key default gen_random_uuid(),
  telegram_id text not null check (telegram_id ~ '^-?(0|[1-9][0-9]{0,18})$'),
  provider text not null default 'composio' check (provider in ('composio', 'native', 'composio_byoc')),
  toolkit text not null check (toolkit ~ '^[a-z][a-z0-9]{1,40}$'),
  trigger_slug text not null check (trigger_slug ~ '^[A-Z][A-Z0-9_]{2,119}$'),
  trigger_id text not null unique,
  connected_account_id text not null,
  auth_config_id text null,
  delivery_type text null check (delivery_type in ('webhook', 'poll')),
  polling_interval_minutes integer null check (polling_interval_minutes between 1 and 1440),
  fallback_reason text null,
  status text not null default 'active' check (status in ('active', 'paused', 'disabled')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  last_event_at timestamptz null,
  last_success_at timestamptz null
);
create index if not exists connector_triggers_owner on public.connector_triggers (telegram_id, toolkit) where status = 'active';
create unique index if not exists connector_triggers_one_per_account on public.connector_triggers (telegram_id, connected_account_id, trigger_slug) where status <> 'disabled';

-- One row per delivered event, kept once (event_id is Composio's id, stable across its retries).
create table if not exists public.connector_events (
  id uuid primary key default gen_random_uuid(),
  event_id text not null unique,
  trigger_id text not null references public.connector_triggers(trigger_id) on delete cascade,
  telegram_id text not null,
  toolkit text not null,
  trigger_slug text not null,
  kind text null,
  subject_id text null,
  group_id text null,
  occurred_at timestamptz null,
  received_at timestamptz not null default now(),
  status text not null default 'pending' check (status in ('pending', 'processing', 'done', 'ignored', 'failed')),
  ignore_reason text null,
  attempts integer not null default 0 check (attempts between 0 and 20),
  next_attempt_at timestamptz null,
  processed_at timestamptz null,
  error_category text null
);
create index if not exists connector_events_due on public.connector_events (next_attempt_at nulls first, received_at) where status in ('pending', 'failed');
create index if not exists connector_events_owner on public.connector_events (telegram_id, toolkit, received_at desc);

-- One row per connected account and tool: where sync has got to. The cursor is text on purpose (a Gmail history id
-- must never pass through a JavaScript number). lease_* gives one worker at a time per mailbox.
create table if not exists public.connector_sync_state (
  id uuid primary key default gen_random_uuid(),
  telegram_id text not null check (telegram_id ~ '^-?(0|[1-9][0-9]{0,18})$'),
  provider text not null default 'composio' check (provider in ('composio', 'native', 'composio_byoc')),
  toolkit text not null,
  connected_account_id text not null,
  account_label text null,
  cursor text null,
  mode text not null default 'initial' check (mode in ('initial', 'incremental', 'recovery', 'paused')),
  status text not null default 'idle' check (status in ('idle', 'running', 'ok', 'partial', 'failed')),
  error_category text null,
  consent_version text null,
  last_success_at timestamptz null,
  last_reconciled_at timestamptz null,
  lease_token uuid null,
  lease_until timestamptz null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (telegram_id, toolkit, connected_account_id)
);

-- Service role only, same as the other agent tables: RLS on, no policies.
alter table public.connector_triggers enable row level security;
alter table public.connector_events enable row level security;
alter table public.connector_sync_state enable row level security;
grant select, insert, update, delete on table public.connector_triggers, public.connector_events, public.connector_sync_state to service_role;

commit;
