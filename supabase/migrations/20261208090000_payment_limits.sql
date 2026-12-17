-- Payment limits (8 Dec 2026): how much Gogo may prepare for payment, per person.
-- Holds amounts and switches only. No card number, expiry, CVV, UPI ID or bank detail is ever stored here.
-- Service-role only; the dashboard reads and writes through the signed-in session on the server.
begin;
create table public.payment_limits (
  telegram_id text primary key,
  per_payment_paise bigint not null check (per_payment_paise between 10000 and 200000000),
  per_day_paise bigint not null check (per_day_paise between 10000 and 200000000),
  per_month_paise bigint not null check (per_month_paise between 10000 and 200000000),
  allow_food boolean not null default true,
  allow_grocery boolean not null default true,
  allow_tickets boolean not null default true,
  allow_hotels boolean not null default true,
  updated_at timestamptz not null default now(),
  check (per_day_paise >= per_payment_paise),
  check (per_month_paise >= per_day_paise)
);
alter table public.payment_limits enable row level security;
revoke all on public.payment_limits from public, anon, authenticated;
grant select, insert, update, delete on public.payment_limits to service_role;
commit;
