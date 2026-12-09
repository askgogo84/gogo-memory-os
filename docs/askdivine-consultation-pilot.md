# AskDivine isolated consultation pilot (disabled by default)

This branch does not connect the existing private dashboard or run general AskGogo tools. It adds a text-only internal API to interpret chart facts. All user identity and consent must be established by a dedicated AskDivine server before signing a request. A browser-generated UUID or client-provided consent flag alone is not authentication.

## Activation gates
1. Provision a dedicated AskDivine identity/data store; configure verified phone or supported auth. Authoritative user session, consent, profile authorization, server-side chart recalculation and revocation are required on the AskDivine server. The broker signs only after those checks.
2. Confirm dedicated provider budget and credentials. Configure ASKDIVINE_ANTHROPIC_API_KEY, ASKDIVINE_CONSULT_SHARED_SECRET (random 32+ characters; server-only, both services), ASKDIVINE_CONSULT_ENABLED=true only after staging tests. No fallback to general AskGogo provider keys.
3. Apply migration in staging first; run concurrency and replay tests, verify service-only RPC permissions; production requires explicit migration readiness. Hard caps: 5 reservations per verified subject per UTC day, 40 globally; 650 max output tokens, 8192 bytes input, no retries. Review pricing and adjust through a reviewed change if necessary.
4. Broker POSTs to /api/integrations/askdivine/consult with x-ad-timestamp (Unix seconds), x-ad-nonce (unique UUID), x-ad-signature (hex HMAC-SHA256 of POST\n/path\n/timestamp\n/nonce\n/exact UTF-8 JSON); content-type application/json. Use same bytes for signing and sending. Payload subject = authenticated user's stable UUID; consent=true; consentVersion=askdivine-consult-v1; language en/kn/hi; question max 600 chars; history max 6 turns; chartFacts max 20 server-recalculated factual lines. Do not send names, phone numbers, raw birth data or unrelated private memory unless a separate explicit scoped integration is designed. Treat response as text, not HTML. Handle 401/429/503/502 without fake AI.
5. Run scripts/verify-askdivine-consultation.mts and repository verify suite. Test staging provider with synthetic chart only. Prove consent revocation, per-subject isolation, concurrent quota and no browser secret. Enable only after both services are configured.
6. WhatsApp requires separate verified identity mapping, explicit subscription, opt-out, approved templates, idempotent delivery and budget. No automatic messages are enabled by this change.

No production migration, secrets or provider calls are implied by opening this PR.
