-- Draft only: service-role purpose-specific quote grants; no provider or financial authority.
-- DO NOT RUN WITHOUT OWNER APPROVAL. Staging only: never apply to qenhjcooyecmatwducpu (AskGogo production) or
-- yazpphublutdodahfwvr (CreditIQ) until the SQL, RLS and concurrency review in docs/commerce/parallel-quotes-dec07.md
-- is signed off. Undo with 20261207060000_commerce_quote_purpose_grants.rollback.sql.
create table public.commerce_quote_purpose_grants (
  owner_id text not null check (length(owner_id) between 1 and 256 and owner_id=btrim(owner_id)),
  provider text not null check (provider in ('instamart','zepto')),
  grant_id uuid,
  revision uuid not null default gen_random_uuid(),
  credential_version text,
  expires_at timestamptz,
  active boolean not null,
  updated_at timestamptz not null default clock_timestamp(),
  primary key (owner_id,provider),
  check ((active and grant_id is not null and credential_version is not null
    and credential_version ~ '^[0-9a-f]{64}$' and expires_at is not null)
    or (not active and grant_id is null and credential_version is null and expires_at is null))
);
alter table public.commerce_quote_purpose_grants enable row level security;
revoke all on public.commerce_quote_purpose_grants from public, anon, authenticated, service_role;
grant select, insert, update on public.commerce_quote_purpose_grants to service_role;

-- The caller MUST be a future independently approved authenticated consent handler.
-- Expected revision is the server-read revision captured before explicit consent.
-- NULL only allows a never-before-existing row. A revoke creates a tombstone even
-- for an absent row so a stale first-time consent cannot resurrect authorization.
create function public.commerce_quote_grant_issue(
  p_owner text, p_provider text, p_expected_revision uuid,
  p_credential_version text, p_expires_at timestamptz
) returns uuid language plpgsql security invoker set search_path = '' as $$
declare v_revision uuid;
begin
  if p_owner is null or p_provider is null or p_credential_version is null
    or p_credential_version !~ '^[0-9a-f]{64}$' or p_expires_at is null
    or p_expires_at <= clock_timestamp()
    or p_expires_at > clock_timestamp() + interval '24 hours' then
    raise exception 'invalid_quote_grant';
  end if;
  if p_expected_revision is null then
    insert into public.commerce_quote_purpose_grants
      (owner_id,provider,grant_id,credential_version,expires_at,active)
      values(p_owner,p_provider,gen_random_uuid(),p_credential_version,p_expires_at,true)
      on conflict (owner_id,provider) do nothing returning revision into v_revision;
  else
    update public.commerce_quote_purpose_grants set
      grant_id=gen_random_uuid(), revision=gen_random_uuid(),
      credential_version=p_credential_version, expires_at=p_expires_at,
      active=true, updated_at=clock_timestamp()
      where owner_id=p_owner and provider=p_provider and revision=p_expected_revision
      returning revision into v_revision;
  end if;
  return v_revision;
end; $$;

create function public.commerce_quote_grant_revoke(p_owner text,p_provider text)
returns uuid language plpgsql security invoker set search_path = '' as $$
declare v_revision uuid;
begin
  insert into public.commerce_quote_purpose_grants(owner_id,provider,active)
    values(p_owner,p_provider,false)
    on conflict(owner_id,provider) do update set
      active=false, grant_id=null, credential_version=null, expires_at=null,
      revision=gen_random_uuid(), updated_at=clock_timestamp()
    returning revision into v_revision;
  return v_revision;
end; $$;

revoke all on function public.commerce_quote_grant_issue(text,text,uuid,text,timestamptz) from public, anon, authenticated;
revoke all on function public.commerce_quote_grant_revoke(text,text) from public, anon, authenticated;
grant execute on function public.commerce_quote_grant_issue(text,text,uuid,text,timestamptz) to service_role;
grant execute on function public.commerce_quote_grant_revoke(text,text) to service_role;
