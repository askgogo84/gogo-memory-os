-- Dedicated server-only transport reservations; no raw phone, OTP or user profile stored.
create table public.askdivine_otp_delivery_reservations_v1(
 event_id text primary key check(event_id ~ '^[A-Za-z0-9_-]{1,128}$'),
 phone_digest text not null check(phone_digest ~ '^[0-9a-f]{64}$'),
 created_at timestamptz not null default now()
);
create index askdivine_otp_phone_time_v1 on public.askdivine_otp_delivery_reservations_v1(phone_digest,created_at);
create index askdivine_otp_time_v1 on public.askdivine_otp_delivery_reservations_v1(created_at);
alter table public.askdivine_otp_delivery_reservations_v1 enable row level security;
revoke all on public.askdivine_otp_delivery_reservations_v1 from public,anon,authenticated;
grant select,insert,delete on public.askdivine_otp_delivery_reservations_v1 to service_role;
create function public.askdivine_reserve_otp_delivery_v1(p_event text,p_phone_digest text)
returns boolean language plpgsql security invoker set search_path=pg_catalog as $$
begin
 if p_event is null or p_event !~ '^[A-Za-z0-9_-]{1,128}$' or p_phone_digest is null or p_phone_digest !~ '^[0-9a-f]{64}$' then return false; end if;
 perform pg_advisory_xact_lock(hashtext('askdivine-otp-transport-v1'));
 delete from public.askdivine_otp_delivery_reservations_v1 where created_at<now()-interval '7 days';
 if exists(select 1 from public.askdivine_otp_delivery_reservations_v1 where event_id=p_event) then return false; end if;
 if (select count(*) from public.askdivine_otp_delivery_reservations_v1 where created_at>=date_trunc('day',now() at time zone 'UTC') at time zone 'UTC')>=50 then return false; end if;
 if (select count(*) from public.askdivine_otp_delivery_reservations_v1 where phone_digest=p_phone_digest and created_at>=now()-interval '1 hour')>=5 then return false; end if;
 if exists(select 1 from public.askdivine_otp_delivery_reservations_v1 where phone_digest=p_phone_digest and created_at>=now()-interval '30 seconds') then return false; end if;
 insert into public.askdivine_otp_delivery_reservations_v1(event_id,phone_digest) values(p_event,p_phone_digest);
 return true;
end $$;
revoke all on function public.askdivine_reserve_otp_delivery_v1(text,text) from public,anon,authenticated;
grant execute on function public.askdivine_reserve_otp_delivery_v1(text,text) to service_role;
