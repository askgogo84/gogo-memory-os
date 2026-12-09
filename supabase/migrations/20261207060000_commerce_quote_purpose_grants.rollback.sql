-- Rollback for 20261207060000_commerce_quote_purpose_grants.sql. DO NOT RUN WITHOUT OWNER APPROVAL.
-- Dropping the table removes every quote-read grant AND every revocation tombstone. Only run it while no consent
-- review can still be open (reviews live 2 minutes) and the consent route is switched off, otherwise a stale review
-- could be confirmed as a first-time grant after the tombstone is gone.
drop function if exists public.commerce_quote_grant_issue(text,text,uuid,text,timestamptz);
drop function if exists public.commerce_quote_grant_revoke(text,text);
drop table if exists public.commerce_quote_purpose_grants;
