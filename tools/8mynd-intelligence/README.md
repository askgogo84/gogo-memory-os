# 8mynd Intelligence Engine

The hosted path uses the existing Python collectors, GitHub Actions, Vercel and Supabase.
AskGogo watchers continue to own personal use cases. This service processes shared public evidence
and supplies workspace reports and proposal-only handoffs. The local Python/SQLite pilot remains available.

## Hosted path

- `python collect.py` checks the original public feeds plus Grants.gov, UK Find a Tender, YC,
  Techstars, Accel Atoms and official competitor documentation. It prints counts and health without requiring hosted credentials.
- The Product report compares documented meeting-transcript MCP capabilities from Granola and Fireflies.
  Gogo Meet is marked unknown pending equivalent evidence. Documentation does not verify plan eligibility or live execution.
- Funding lists announced programs and open grant notices. Sales lists active tender notices matching the configured topics.
  These are research leads. Eligibility, fit, contacts and procurement terms need human verification.
- The existing `8mynd-intelligence.yml` workflow is scheduled at 07:00 IST. Its production job runs on `main`
  only after `INTELLIGENCE_BATCH_ENABLED=1` is configured. It uses the existing `Production` environment,
  `INTELLIGENCE_INGEST_URL` and the protected `INTELLIGENCE_INGEST_TOKEN`.
- Vercel keeps `INTELLIGENCE_ENABLED`, `INTELLIGENCE_MODEL_ENABLED` and scoped tokens server-side.
  With the model enabled, each UTC day's batch makes one bounded request with the existing Anthropic credential.
  An operator can manually request one retry of a saved `evidence_only` batch. The retry keeps the existing public evidence.
  The model sees public evidence only, gets no tools, and must cite evidence IDs from the input. Failures
  are recorded as `evidence_only`. Daily batches and department reports are retained for 90 days.
- Apply `supabase/migrations/20261205054926_8mynd_intelligence.sql` after the workspace schema.
  Provision permitted workspace/profile pairs in `intelligence_profiles`. Workspace owners and admins can read
  their enabled reports. Other current members need an explicit `intelligence_profile_members` assignment.
  A revoked workspace membership removes that assignment. Provision only intended workspace profiles.
- Signed-in members read `/api/intelligence/workspace/<workspace-id>?profile=product&format=html`.
  The `growth` and `research` profiles use the same endpoint. The JSON response is the default.
  Same Brain recognizes `8mynd intelligence product`, `growth` or `research` for members of the
  specifically configured `INTELLIGENCE_FOUNDER_WORKSPACE`.
  `8mynd intelligence hachi` shows a read-only Hachi proposal inbox within the Product profile's existing access scope.
- The existing Daily AI Journal can pull `/api/intelligence/handoff/journal` through an approved connector that
  adds its own bearer token from secure storage. Use returned items as leads for independent research, and retain
  existing editorial approval and publishing controls. If the endpoint is unavailable, continue the existing
  editorial research workflow. Keep the current automation and its schedule.
- Hachi reads `/api/intelligence/handoff/hachi` with a separate bearer token. Results carry
  `approval_required: true` and `execution_allowed: false`. Review and delegation remain with the governed
  runtime. The route has no posting, outreach, purchase, or execution operation.

### Release acceptance

Run the Python suite, live collectors, `node --import tsx --test tools/8mynd-intelligence/hosted.test.mts`,
typecheck and repository CI. Verify the migration against staging. Confirm the authenticated workspace dashboard
with two separate tenants, department grants and a revoked member. Confirm the ingest receipt and provider-returned
model, then check the scoped Journal and Hachi handoffs with distinct credentials. Enable the scheduler after those
checks and inspect the first scheduled receipt and its corresponding persisted report. Disable the scheduler and
the server-side feature flag to stop collection and reads while retaining recorded evidence.

## Local pilot quick start

From the branch checkout:
```sh
cd tools/8mynd-intelligence
python -m unittest -v
python engine.py ingest
# Optional: also monitor public releases of Hachi, Utopia, NVIDIA Auto Ontology and Design Agent
python engine.py ingest --releases
python engine.py briefing
python engine.py signals --product SecondBrain --days 7
python engine.py handoffs --product AskGogo
```
For a persistent local Docker service:
```sh
export INTELLIGENCE_TOKEN="$(python -c 'import secrets; print(secrets.token_urlsafe(32))')"
docker compose up -d --build
docker compose logs intelligence
```
Keep the token in a secure local secret manager; do not commit it. Dashboard:
http://localhost:8765 (Basic username intelligence, password is the token).
The scheduler runs immediately and every 24 hours while the service is running.
The optional release adapter can be enabled by adding --releases to the container command.
It monitors published GitHub releases only, not all commits or feature announcements;
GitHub unauthenticated rate limits and unavailable repositories are reported as partial source failures.
The volume persists across container restarts. Local loopback only: do not expose
this pilot to the public internet. TLS, tenant-scoped auth and an actual production
database are prerequisites to any remote or multi-tenant rollout.

## End-to-end data flow

Public feeds -> bounded fetch, validate timestamps and links, normalize ->
SQLite source-linked observations + immutable content revisions ->
deterministic product/category scoring -> founder dashboard, filtered search,
daily or weekly briefing -> read-only engineering and journal proposals ->
human review -> integration owner decides whether to open a governed action.

The original link, published time, first/last observed time, content fingerprint,
source health and review decision remain associated with every signal.
Feed failure and stale feeds are visible and never delete prior evidence.
A changed content fingerprint invalidates an earlier review. An empty healthy
feed is not a failure. Source content is untrusted and never independently
verified merely by ingestion. Scoring uses a transparent keyword heuristic,
not a model; it is intentionally a baseline requiring calibration.

## API contract (schema_version: 1)

Bearer token or local Basic auth; all endpoints read-only:
- GET /api/signals?product=SecondBrain&days=7&q=memory&limit=20
- GET /api/handoffs?product=AskGogo&days=1
- GET /briefing?days=7
- GET / (dashboard)

Product filters: AskGogo, SecondBrain, Gogo Meet, CreditIQ, FolioIQ, Sarala, 8mynd.
Review CLI (local operator only):
```sh
python engine.py review SIGNAL_ID research "Investigate independently"
python engine.py review SIGNAL_ID verified-source "Original source checked; link and evidence here"
python engine.py review SIGNAL_ID reject "Duplicate or irrelevant"
```
A verified-source review is a human assertion, not an automated independent fact
check. No approval in this service grants permission to execute actions.

## Integrations and responsibility boundaries

- Same Brain: ingest only source-linked public signals, retain fingerprints and
  source status; do not treat claims as personal memory or verified facts.
- Hachi: handoffs have execution_allowed=false and approval_required=true.
  The receiving agent must verify source and capability evidence, create its
  own versioned proposal, enforce policy, obtain approval and log execution.
- Claude's AskGogo work: consumes the read-only API only after an integration
  owner provisions authenticated transport. User-specific subscriptions,
  WhatsApp delivery and consent are owned by the existing watcher subsystem.
- 8mynd Daily AI Journal: /api/handoffs supplies source-linked angles, not
  publication-ready copy. Editorial research, corroboration and publishing
  approval remain in the existing journal workflow.
- SecondBrain: internal pilot only; tenant ACL, connectors, RLS and per-tenant
  scheduling must be designed before external customer data enters the service.
- CreditIQ/FolioIQ/Sarala: classification rules only. Official issuer, regulator,
  AMC and government adapters must be added before making freshness claims.
- Competitor roadmap: category tags are leads, not verified capability comparisons.
  Sales and fundraising tags are leads, not qualified contacts or outreach.

## Acceptance and next gates

Unit tests cover idempotence, product filtering, revision invalidation, failures,
staleness, malformed records, source parsing, HTML escaping and proposal boundary.
Run the actual ingestion and inspect /api/signals and /api/handoffs before enabling
any scheduled customer workflow. Verify source license, API/feed availability,
redistribution rights, accuracy and costs. Do not reproduce full transcripts or
upstream articles: this pilot stores a short excerpt and original source link.
Further production gates: actual competitor/official sources, cross-source story
clustering, independently verified evidence, relevance calibration, model-assisted
analysis with strict structured output, durable scheduling, monitoring, access
control and a connector integration review.
