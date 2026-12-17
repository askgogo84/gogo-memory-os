# Living Knowledge release candidate — 6 Dec 2026 IST
PR #1670, based on Hachi #1661. Original implementation, no GPL source reused. Dedicated workspace source store and current shared-report projection; no derived personal copy.
 
## Included code
- Dedicated RLS-enabled service-only workspace source table, current revision CAS replacement/deletion, role checks in SQL, member-departure cascade, expiry exclusion, audit in the same transaction.
- Owner/admin publication of exact approved document text and human-reviewed meeting notes. TXT/MD upload, Gogo Meet reviewed JSON import, automatic evidence projection on retrieval; no background Drive/transcript sync. Thirty-day access expiry is not automatic physical purge. Explicit delete or member/workspace cascade removes current content. Historical audit holds only revision/ID, not content.
- Evidence graph: explicit field labels, source/excerpt nodes, same-label review warning. It is a deterministic evidence graph, not model-inferred semantic ontology. Quotes are untrusted source evidence and not certified facts.
- Personal command `search my living knowledge: topic` reads current explicitly saved authenticated notes only with affirmative consent, global memory switch and separate per-actor allowlist. No personal store replication or enterprise lookup.
- Read-only workspace MCP tool bound to one configured active member/workspace with hashed bearer token, no browser origin, bounded JSON and fresh membership. No write tools or external action execution. Hachi centralized grant/approval integration and OAuth are not claimed.
- Gogo Meet companion draft PR #3: local-only reviewed notes export, no raw transcript/audio/draft.
 
## Staging and verification
Migration 20261205191951 applied to dedicated askgogo-hachi-staging; 11 staging SQL assertions passed in one transaction rolled back (tenant separation, viewer write denial, current revision, stale deletion, expiry and deletion). No real customer data. Earlier full regression run 47557568016: 836/837 passed, one pre-existing weather fixture clock issue corrected without production weather changes. Exact current branch CI and authenticated app/MCP/desktop acceptance required.
 
## Enablement checklist
Use a dedicated synthetic workspace with approved test actors. Never expose customer data before tests. Branch-specific preview env must point to staging, not production. `GOGO_LIVING_KNOWLEDGE_ENABLED=1`, `GOGO_LIVING_KNOWLEDGE_WORKSPACES=<workspace UUID>`, `GOGO_LIVING_KNOWLEDGE_STORE=1`; optional personal `GOGO_LIVING_KNOWLEDGE_PERSONAL=1` and `GOGO_LIVING_KNOWLEDGE_PERSONAL_ACTORS=<exact actor IDs>`; optional MCP workspace and actor plus SHA256 of a dedicated high-entropy token (configure through secret manager, never commit or print raw token). Workspace source sharing is all-member only; granular department/participant ACL and recurring ingestion/purge jobs remain further work.
 
Gate: exact-head full regression/typecheck/build; compose with active Hachi, intelligence #1667 and CRM #1668; independent code/security review; real signed-in synthetic UI, API, MCP, personal consent/forget and desktop export/import acceptance; production DB migration and owner-only/authorized pilot allowlist; rollback flag off. No production promotion or config mutation performed here. Vercel environment listing was forbidden (403), so preview DB binding/feature flags not verified. Do not claim activation.
