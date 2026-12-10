begin;
set local lock_timeout = '5s';
alter table public.notification_deliveries
  drop constraint notification_deliveries_source_check,
  add constraint notification_deliveries_source_check
    check (source in ('briefing','followup','price_comparison','travel_research','watch_alert','run_outcome','browser_notice','proactive_notice'));
commit;
