-- Channel links (15 Dec 2026): one AskGogo account reachable from more than one messaging app.
-- channel_links      which outside chat (for now: a Telegram chat) belongs to which AskGogo owner.
-- channel_link_codes one-time, 15-minute codes that prove the person opening the new chat owns the account.
--                    Only the SHA-256 of a code is stored.
-- Service-role only. No message content, phone number or token is stored in either table.
begin;
create table public.channel_links (
  id bigint generated always as identity primary key,
  channel text not null check (channel in ('telegram')),
  external_id text not null check (external_id ~ '^-?[1-9][0-9]{0,19}$'),
  owner_id text not null check (owner_id ~ '^-?[1-9][0-9]{0,19}$'),
  created_at timestamptz not null default now(),
  unique (channel, external_id)
);
create index channel_links_owner on public.channel_links (owner_id, channel);
create table public.channel_link_codes (
  code_hash text primary key check (code_hash ~ '^[0-9a-f]{64}$'),
  channel text not null check (channel in ('telegram')),
  owner_id text not null check (owner_id ~ '^-?[1-9][0-9]{0,19}$'),
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);
alter table public.channel_links enable row level security;
alter table public.channel_link_codes enable row level security;
revoke all on public.channel_links, public.channel_link_codes from public, anon, authenticated;
grant select, insert, delete on public.channel_links to service_role;
grant select, insert, update, delete on public.channel_link_codes to service_role;
commit;
