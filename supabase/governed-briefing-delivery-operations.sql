-- Run after governed-followup-delivery-operations.sql on existing ledgers.
-- Seed the applicable daily briefing template tariff separately.
begin;
set local lock_timeout = '5s';
alter table public.gogo_governed_connector_prices
  drop constraint gogo_governed_connector_prices_operation_check,
  add constraint gogo_governed_connector_prices_operation_check
  check(operation in ('google.calendar.refresh','google.calendar.read','google.calendar.move','google.calendar.delete','google.calendar.booking.create','google.calendar.create','google.workspace.refresh','google.gmail.read','google.gmail.send','google.drive.read','google.contacts.read','bolna.call.v1','bolna.execution.read.v1','whatsapp.twilio.outcome.send','whatsapp.meta.outcome.send','whatsapp.meta.outcome.template','whatsapp.twilio.outcome.template','whatsapp.twilio.watch.send','whatsapp.meta.watch.send','whatsapp.twilio.reminder.send','whatsapp.meta.reminder.send','whatsapp.twilio.reminder.template','whatsapp.meta.reminder.template','whatsapp.twilio.followup.template','whatsapp.meta.followup.template','whatsapp.twilio.briefing.template','whatsapp.meta.briefing.template','swiggy.instamart.checkout.read','swiggy.instamart.order.read','browserbase.control.read','browserbase.context.create','browserbase.session.standard','browserbase.session.extended'));
commit;
