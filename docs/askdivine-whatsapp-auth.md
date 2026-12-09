# AskDivine WhatsApp authentication delivery

Use Supabase Auth's Send SMS HTTPS hook on the dedicated AskDivine project (not AskGogo's database). Supabase generates and verifies the OTP and mints its own verified phone session. AskGogo's existing approved WhatsApp authentication sender transports the code only. No AskGogo dashboard session, waitlist exemption, automatic AskGogo account, or private data access is created.

## Deployment gates
- Apply the isolated OTP transport migration in staging, verify replay and atomic limits; production migration only after CI and staging verification.
- Configure Supabase Auth Send SMS hook URL https://app.askgogo.in/api/integrations/askdivine/auth-hook. Use the generated hook signing secret as ASKDIVINE_AUTH_HOOK_SECRET on AskGogo server only. Never publish or log it. Verify exact webhook signature format against Supabase docs.
- Review existing approved WhatsApp authentication template and business identity for this cross-product usage. Only then set ASKDIVINE_AUTH_TEMPLATE_REUSE_APPROVED=true and ASKDIVINE_AUTH_HOOK_ENABLED=true.
- Enable phone sign-in on the dedicated Supabase project, confirm six-digit OTP, expiry, CAPTCHA, rate limits and applicable country rules. Test with a consenting number. No SMS or Verify subscription required for this architecture.
- The transport caps attempts at 50/day globally, five/hour per phone and 30-second cooldown. It reserves before send, rejects replay and returns failure on uncertain provider response (no retry from this service). Supabase enforces OTP verification limits separately.
- UI must clearly say a verification message will arrive from AskGogo, and must not claim provider delivery until actually observed. Do not disable the existing AskGogo access gate.
- Daily spiritual notifications are a separate opt-in with dedicated approved templates, revocation, delivery receipts, quotas and idempotency; never infer consent from OTP sign-in.
- Current status: disabled-by-default code only; no production migration, hook setup, secret or real OTP sent as part of this change.
