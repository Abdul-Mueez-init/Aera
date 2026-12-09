# Aera docs v2 — what was inspected, what disagreed, what could not be verified

> This file is the audit trail for the `aera-docs-v2/` set. It is not Project Knowledge content for Claude's coding work — it is for Moiz.

## What was inspected (all at commit `6c35294`, read-only)

- `backend/prisma/schema.prisma` — read in full (1,672 lines): **56 models, 43 enums**.
- Backend tree: `backend/src/modules/` (14 modules, every file listed), `backend/src/common/`, `src/app.ts` (route mounting + feature-flag gating), `src/config/env.ts` (all feature flags), `backend/package.json` (stack + scripts).
- Key enforcing code read directly: `common/auth/auth.middleware.ts` (`requireRole`), `modules/jobs/job.policy.ts` (technician assignment enforcement), `modules/jobs/handshake.service.ts` (derived code, atomic attempt lockout), `modules/portal/portal.access.ts` (JOB/WORKSPACE scope pinning), `modules/payments/payment.port.ts` + `sandbox.provider.ts` (provider port + only adapter), `modules/ai/ai.service.ts` (Gemini tool-calling design), `modules/dashboard/dashboard.service.ts` (actual dashboard contents), storage adapter references.
- Flutter: `pubspec.yaml` (full dependency list), `lib/core/` (theme tokens read in full: colors, typography, spacing, radii, theme wiring; widgets; network; router), `lib/features/` tree (16 features), `test/` layout; offline-related code searched across `lib/`.
- Repo docs at HEAD: `context.md`, `PRD.md`, `plan.md` (headings), `architecture.md` (structure + full ADR list), `schema.md`, `ERD.md`, `design.md` (structure), `rules.md` (read in full), `AI_PROJECT_CONTEXT.md` (size/structure), `docs/screens/` (contents listed).
- Locked-decision sources: the gap-fulfilment plan v1 and the previous docs bundle (`aera-v1-docs-update/`, incl. its CHANGES.md) — used for locked decisions only; its code facts were treated as stale until re-checked.
- Backend test layout: 70 test files listed by name (incl. tenancy, tenant-integrity, route-authorization, payment-idempotency, photo-upload-security, portal suites).

## Where the old docs / old bundle disagreed with the current code (code won)

1. **Model count & lifecycle.** Old bundle: 32 models, classic flow only. Code at `6c35294`: **56 models, 43 enums**, with a whole service-request-first lifecycle (ServiceRequest + events/uploads/attachments/messages, AppointmentProposal/Hold, CompanyService/zones/hours/skills) that the old bundle did not describe. All v2 docs describe the code as it is.
2. **"Payments are manual recording only."** (Old bundle + gap plan wording.) Code: a full provider-port payment architecture exists — checkout sessions, signed webhooks, refunds, disputes, deposit invoices, credit applications — **but the only provider adapter is the sandbox provider (dev/test)** and online payments are feature-flagged. v2 documents both halves precisely: manual recording is the production-real path; card checkout is NOT live. The gap plan's Phase-1 wording ("manual payment recording") should be read with this correction.
3. **Offline.** Old bundle/PRD language upgraded offline to a "full offline-first V1 requirement" in a way that could be read as partially existing. Code: **no offline execution outbox exists in the Flutter app** — only session preservation on network failure in `api_client.dart`. v2 marks offline as PLANNED everywhere.
4. **Portal mechanism.** Settled in favour of the code (grants → sessions, ADR-020); the legacy 30-day `CustomerPortalToken` is documented as deprecated. (The old bundle had already flagged this; v2 confirms it against the schema.)
5. **AI assistant status.** Old repo docs (context/PRD at HEAD) present the AI Job Assistant as a product feature ("wow moment", Phase 11). Locked decision parks it. Code exists and is tested. v2 documents it as PARKED in `context.md`, `PRD.md` and `architecture.md` — the repo's own docs at HEAD still describe it as a feature, so expect that tension until the repo docs are replaced (phases.md task 0.5).
6. **Dashboard ≠ owner report.** The repo dashboard computes jobs-by-status, request counts, outstanding balances and revenue-this-month. The locked "5-number owner report" (revenue per tech, callback rate, renewals due, average ticket, unsold quotes) is a different, planned deliverable. v2 keeps them separate; the old bundle blurred them.
7. **Invoice reminders.** Enum value `INVOICE_PAYMENT_REMINDER` exists, but the schema itself comments that **no emitter exists yet**. v2 does not claim automated reminders are live.
8. **ADR numbering collision in the repo's own architecture doc.** `docs/architecture.md` at HEAD lists "ADR-018 — Booking is additive and server-authoritative" in its API-contract section and a second "ADR-018 — Verified arrival is derived from the handshake" in the ADR list. v2 cites ADR numbers only where unambiguous and flags the collision here rather than propagating it.
9. **`ActivityEvent`.** Already flagged in the old bundle and re-confirmed: no such model exists; audit lives in the history/event tables. v2 ERD/schema omit it.
10. **Payments unique constraint.** Re-confirmed at `6c35294`: idempotency uniqueness is on `payment_operations (companyId, idempotencyKey)`; `payments.idempotencyKey` is traceability only (schema comment says so explicitly). Old blueprint docs that put the unique on `payments` are wrong.
11. **Docs/screens.** The task brief assumed per-screen files under `docs/screens/`; the folder contains only `stitch_new_project_initiation.zip`. `design.md` v2 is therefore built purely from theme/widget code and says so.
12. **Stale "Phase" numbering.** The repo's `plan.md` phases 0–13 and "v2 Phases 1–8" are executed history. `phases.md` v2 is a fresh forward roadmap (Phase 0 close-out → Phase 1 V1 → Phase 2 business → Phase 3 V2) and says so, to stop Claude confusing repo-history phases with remaining work.

## What could NOT be verified in this pass (flagged, not guessed)

- **Per-endpoint role splits** for a handful of access-matrix cells (marked **[U]** in `PRD.md`): e.g. whether team-member administration is OWNER-only on every endpoint, and dispatcher rights on field-execution endpoints. The dominant patterns (managerRoles = OWNER+DISPATCHER on 45 route usages; OWNER-only on 8; technician assignment checks in `job.policy.ts`) were verified; the marked cells need a route-by-route read before being relied on for a security claim.
- **Production flag states.** `env.ts` defines the flags; which flags are ON in the live EC2 environment was not inspected (no server access in this pass). "Built" in these docs means "in code at `6c35294`", not "enabled in production".
- **Test pass/fail at `6c35294`.** No test suite was run for this documentation pass. Pack-1 re-verification at this commit remains open (phases.md task 0.1). Earlier verified counts (payments 21/21, photo-upload 5/5) apply to `5aec3fe` only.
- **DB-4** (live portal sign-in acceptance) remains unrun — nothing in this docs set changes that.
- **The stashed Windows-clone WIP** was not inspected (per instructions); only its existence and resolution step are documented.
- **Flutter widget-level design detail** beyond the token files and shared widgets (e.g. per-screen local widgets, any ad-hoc spacing) was sampled, not exhaustively audited; `design.md` limits its claims accordingly.
- **Deployment details** (exact EC2 restart command, live env values) are outside the repo and remain as previously recorded in project memory.
