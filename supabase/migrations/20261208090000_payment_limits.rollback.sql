-- Rollback for 20261208090000_payment_limits.sql. Removes every saved limit; payments then run with no limits set.
begin;
drop table if exists public.payment_limits;
commit;
