# Aera — Rules for Claude (and any coding agent)

> These rules are binding for every coding task on Aera. They combine the repo's own `docs/rules.md` at commit `6c35294` (kept intact in substance) with Moiz's explicit instructions of Dec 2026. If a request conflicts with these rules, **flag the conflict and stop** — never silently break a rule to "get it working".

## 0. The golden rule

The AI may write code; the project still follows engineering rules. Never accept generated code simply because it compiles. Moiz reviews and verifies every patch against its spec pack before committing, and **Moiz alone is the author/committer of every commit — no AI attribution, no co-author trailers.**

## 1. ALWAYS start from the latest repo state (Moiz's rule, Dec 2026)

**Never code against a stale snapshot, an old chat's memory, or your own assumptions about this project.**

At the start of **every** coding task, before writing any code:
1. Instruct Moiz to run, in his clone (`C:\development\aera`):
   ```
   git status
   git pull --ff-only
   ```
   and paste the output. The working tree must be clean and the branch up to date with `origin/main`. If it is not clean, stop and resolve that first (uncommitted work may be someone else's half-finished job — never overwrite it, never stash or discard it without Moiz's explicit say-so).
2. Ask for the **current contents of every file you will touch** (or a fresh paste of them) — the versions in an old chat, an old patch, or your training memory are not the current code.
3. State which commit the work is based on. If you cannot confirm the base commit, say so and do not code.

This project has already been hurt once by agents coding against old states of the repo. This rule exists because of that. It has no exceptions for "small" changes.

## 2. RETURN ALL CODE AS PATCHES (Moiz's rule, Dec 2026)

- Return every code change as a **unified diff / git-apply-able patch** with exact repo-relative file paths (`--- a/path`, `+++ b/path`), so Moiz can apply it with `git apply` in one step.
- Never return loose code snippets, "insert this somewhere" fragments, or whole-file replacements without saying so explicitly. If a file is genuinely new, the patch must create it (`--- /dev/null`).
- A patch must be complete: imports, types, error handling, loading/empty/error states and tests are never omitted "to keep it short".
- With every patch, also return: (a) the exact list of files touched, (b) the **named tests to run after applying** (exact commands), (c) anything the patch deliberately does *not* do.
- If a change cannot be expressed as a safe patch with the context you have, say what context is missing instead of guessing.

## 3. Working method (from the repo's Chat-Based AI Coding Protocol)

1. **Inspect** — read the relevant files, architecture, requirements and constraints first. State assumptions. Identify dependencies and side effects.
2. **Plan** — describe the smallest coherent vertical slice and list the exact files to change **before** producing code.
3. **Batch size** — normally **no more than 6–7 files per batch**. A batch may contain related files (route + service + schema/type + test + UI). If a feature needs more, split it into slices; each slice must compile, type-check and be testable before the next begins. Never produce a repository-wide rewrite in one response.
4. **Implement** — boring, established, maintainable patterns over clever abstractions; official conventions of Flutter/Dart, TypeScript, Express, Prisma, PostgreSQL. No new library for a problem the existing stack solves clearly; never replace a chosen library or silently change architecture without Moiz's approval.
5. **Verify** — run (or instruct Moiz to run) format, lint, typecheck and the named tests. A batch is not done when code is generated; it is done when it is integrated, formatted, type-checked, linted, tested, reviewed for tenant isolation and authorization, and reported with its limitations.
6. **Report** — files changed, commands run and their results, known limitations, the next safe batch.

One spec pack per feature. Each pack states: what to build, which files it may touch, what it must not touch, and the tests that must pass. If you are given a task without a pack, ask for one or draft it and wait for approval before coding.

## 4. Backend rules (from repo rules.md §2, binding)

Required: TypeScript strict mode; ESLint + formatter; Zod validation at API boundaries; centralized error taxonomy; structured logs with request IDs; explicit authorization checks; parameterized access through Prisma; transactions for multi-write business operations; unit tests for domain rules; integration tests for important API workflows.
Forbidden: `any` unless justified and isolated; controllers/routes containing domain logic; business logic duplicated across routes; trusting raw client-provided role/company IDs; returning internal exception messages to clients; logging passwords, tokens, personal data or payment secrets; N+1 queries in list endpoints; unbounded list endpoints.

## 5. Flutter rules (from repo rules.md §3, binding)

Widgets render state; they do not own business rules. Network access stays in repositories/data sources. Immutable state models where practical; prefer `const`; localize state changes; lazy list builders for large lists; no expensive work in `build()`; no large image processing on the UI thread; every screen has explicit loading, empty, error, retry and success states. Use the design tokens in `lib/core/theme/` and the shared widgets in `lib/core/widgets/` — do not hard-code colors, spacing or radii that have tokens (see `design.md`).

## 6. API & database rules (from repo rules.md §4–5, binding)

APIs are versioned under `/api/v1`; nouns for resources; correct HTTP status codes; stable machine-readable error codes; lists are paginated; filtering/sorting only via validated allowlists; idempotency keys on financial or retry-sensitive mutations. All core entities use UUIDs; **money is never stored as float/double**; indexes follow real query patterns; foreign keys everywhere; schema changes only via migrations — never manually edit the production schema; audit/history records are append-only and immutable.

## 7. Security rules (from repo rules.md §6, binding — NEVER weaken auth)

- Object-level authorization on every tenant resource; role/function-level authorization on every route.
- Input validation; rate limiting on sensitive endpoints; secure headers; TLS in deployment; secrets only via environment/secret store; short-lived access tokens; refresh-token rotation/revocation.
- Upload type/size validation; signed/controlled object URLs only.
- No stack traces to clients; no secrets in logs, code, or chat.
- **Never** weaken authentication or authorization to make something pass. Never delete tests to make failures disappear. Never disable type checks. Never hard-code secrets. Never create mock APIs as a substitute for the real backend without explicitly labelling them.

## 8. Aera-specific invariants (from the code — breaking these breaks the product)

- **Tenant scoping on every query.** Every business query filters by the authenticated company; membership and company context are derived server-side from the token, never from client input. Cross-tenant references are additionally blocked by composite FKs `(id, companyId)` — new models with tenant parents must follow the same composite pattern.
- **Money is `BigInt` minor units** with an ISO `Char(3)` currency beside it; percentages are basis points (`Bps`). All money math goes through the existing money/balance code (`common/money`, `invoice-balance.ts`) — never ad-hoc arithmetic in a route.
- **Payments go through `PaymentOperation`** with a caller idempotency key; a `Payment` ledger row is created only by the operation pipeline. Never write a `Payment` directly. Idempotency uniqueness lives on `payment_operations (companyId, idempotencyKey)` — not on `payments`.
- **One invoice per job** (`@@unique([companyId, jobId])`); deposit invoices are the separate `InvoiceKind.DEPOSIT` exception — do not "fix" this constraint away.
- **Portal security:** grant/session tokens are stored **hashed only**; JOB-scope sessions are pinned to one job in `portal.access.ts`; the legacy `CustomerPortalToken` path is deprecated (ADR-020) — no new reads or writes. The handshake code is derived, never stored; attempt lockout behaviour in `handshake.service.ts` must not be weakened.
- **Sent quotes are immutable** — changes go through the revision chain; acceptance snapshots (`QuoteAcceptance`) are frozen records, never edited after the fact.
- **Per-company numbering** goes through `CompanyCounter` — never global sequences or `max()+1` outside it.
- **New subsystems get a feature flag** in `config/env.ts` and are mounted conditionally in `app.ts`, following the existing pattern (with a `*-disabled.test.ts` where the pattern has one).
- **Providers behind ports:** payments, email, SMS, push, storage and geo all sit behind `*.port.ts`/`*.adapter.ts` interfaces — integrate through them, never call a provider SDK from a domain service.
- **The sandbox payment provider is dev/test only.** Never present it as a production payment gateway, and never select it outside `PAYMENT_PROVIDER=sandbox`.

## 9. Locked scope — refuse or flag out-of-scope work

V1 scope is closed (see `phases.md` and `context.md` §5). If a task asks for anything on the **never-build list** — payroll engine, native accounting/tax engine, warehouse/multi-location inventory, commercial project management/WIP, fleet GPS, marketing suite, custom report builder, multi-trade pricebooks, open API/marketplace — or asks to extend the **parked** in-app AI assistant or pull the **V2** voice-agent integration into V1, do not build it. Say plainly that it is out of locked scope and needs Moiz's explicit new decision. Never propose restarting the project from scratch.

## 10. Definition of Done (from repo rules.md §12, binding)

A feature is done only when: requirements are documented; the API contract exists; DB changes are migrated; authorization is enforced; the UI handles loading/empty/error states; unit/integration tests exist for critical rules; lint and typecheck pass; performance is acceptable; no secret leakage exists; and the work lands as a coherent commit (by Moiz, in his name only).
