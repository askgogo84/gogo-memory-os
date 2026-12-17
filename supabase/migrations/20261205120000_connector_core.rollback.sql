-- Rollback for 20261205120000_connector_core.sql. DO NOT RUN WITHOUT OWNER APPROVAL. Project: qenhjcooyecmatwducpu.
-- Drops only the three connector tables. Nothing else references them.
begin;
set local lock_timeout = '5s';
drop table if exists public.connector_events;
drop table if exists public.connector_sync_state;
drop table if exists public.connector_triggers;
commit;
