-- Push notifications for the AskGogo app (18 Dec 2026): reminders and alerts reach a phone without WhatsApp.
-- push_subscriptions  one row per browser/app install that said yes to notifications.
-- push_messages       what to show. The push itself carries no content: the app fetches these with the person's
--                     own signed-in session, so nothing readable passes through Google's or Apple's push service.
-- Service-role only.
begin;
create table public.push_subscriptions (
  endpoint_hash text primary key check (endpoint_hash ~ '^[0-9a-f]{64}$'),
  owner_id text not null check (owner_id ~ '^-?[1-9][0-9]{0,19}$'),
  endpoint text not null check (endpoint ~ '^https://' and length(endpoint) <= 1000),
  created_at timestamptz not null default now(),
  last_ok_at timestamptz
);
create index push_subscriptions_owner on public.push_subscriptions (owner_id);
create table public.push_messages (
  id bigint generated always as identity primary key,
  owner_id text not null check (owner_id ~ '^-?[1-9][0-9]{0,19}$'),
  title text not null check (length(title) <= 80),
  body text not null check (length(body) <= 400),
  url text not null default '/dashboard/chat' check (url ~ '^/dashboard' and length(url) <= 200),
  created_at timestamptz not null default now(),
  shown_at timestamptz
);
create index push_messages_pending on public.push_messages (owner_id, created_at) where shown_at is null;
alter table public.push_subscriptions enable row level security;
alter table public.push_messages enable row level security;
revoke all on public.push_subscriptions, public.push_messages from public, anon, authenticated;
grant select, insert, update, delete on public.push_subscriptions, public.push_messages to service_role;
commit;
