-- Isolated, server-only AskDivine consultation reservations. No birth data, questions, messages or phone numbers are stored.
create table if not exists public.askdivine_consultation_reservations_v1 (
  nonce uuid primary key,
  subject_digest text not null check (subject_digest ~ '^[0-9a-f]{64}$'),
  utc_day date not null,
  reserved_at timestamptz not null default now()
);
create index if not exists askdivine_consult_v1_day_subject on public.askdivine_consultation_reservations_v1(utc_day, subject_digest);
alter table public.askdivine_consultation_reservations_v1 enable row level security;
revoke all on table public.askdivine_consultation_reservations_v1 from public, anon, authenticated;
-- Serialize reservations across all subjects. Both per-user and global caps count attempts, including provider failures.
create or replace function public.askdivine_reserve_consultation_v1(p_subject text,p_nonce uuid)
returns boolean language plpgsql security definer set search_path = pg_catalog as $$
declare d date := (now() at time zone 'UTC')::date;
begin
  if p_subject is null or p_subject !~ '^[0-9a-f]{64}$' or p_nonce is null then return false; end if;
  perform pg_advisory_xact_lock(hashtext('askdivine-consultation-reservation-v1'));
  delete from public.askdivine_consultation_reservations_v1 where utc_day < d-7;
  if exists (select 1 from public.askdivine_consultation_reservations_v1 where nonce=p_nonce) then return false; end if;
  if (select count(*) from public.askdivine_consultation_reservations_v1 where utc_day=d)>=40 then return false; end if;
  if (select count(*) from public.askdivine_consultation_reservations_v1 where utc_day=d and subject_digest=p_subject)>=5 then return false; end if;
  insert into public.askdivine_consultation_reservations_v1(nonce,subject_digest,utc_day) values(p_nonce,p_subject,d);
  return true;
end;
$$;
revoke all on function public.askdivine_reserve_consultation_v1(text,uuid) from public,anon,authenticated;
grant execute on function public.askdivine_reserve_consultation_v1(text,uuid) to service_role;
