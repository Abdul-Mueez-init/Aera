# Aera voice agent — Retell setup pack (internal)

> **Internal.** This folder is for whoever sets a shop up (done-for-you onboarding). It is not customer-facing and not a public API reference. Phase 3.2, Batch A.
>
> **Source of truth is the code**, read at commit `afaf93f` ("Retell adapter endpoint"): `backend/src/modules/agent/` (`agent.routes.ts`, `agent.retell.ts`, `agent.schemas.ts`, `agent.pinning.ts`, `agent.auth.ts`, `agent.service.ts`, `agent.write.service.ts`, `agent.provisioning.ts`) and `backend/scripts/issue-agent-credential.ts`. If this folder and the code disagree, the code wins and this folder is wrong. Older docs in `docs/` still say the voice-agent integration "does not exist yet" and that Aera has no Equipment model; both are stale.
>
> **Two kinds of statement in this pack.**
> - Anything about **Aera** (URLs, parameters, limits, error codes) was read from the code.
> - Anything about **Retell** is a recollection of Retell's documentation and has **not been checked against a live Retell account**. Every such statement is marked **VERIFY IN DASHBOARD** and has a matching line in the checklist at the end of `runbook.md`. Do not treat a VERIFY item as fact until someone has done the check and written the result down.

> [!CAUTION]
> **Outbound follow-up calls (Phase 3.5):** do not call real US customers until the shop has confirmed its consent basis with a lawyer. A phone number on file is not proof of consent. Turning `AGENT_FOLLOW_UP_ENABLED` off does **not** stop a list already fetched: stop the dialer too. See `outbound-runbook.md`.

## The flow

This is the inbound missed-call flow. Outbound follow-up is separate and has its own two files below.

```text
Customer calls the shop's own number
        │  nobody answers (missed call)
        ▼
Carrier forwards the call to the Retell number
        │  (that number IS the shop's "agent number" in Aera)
        ▼
Retell AI agent talks to the caller
   1. lookup_shop           GET  /api/v1/agent/company
   2. check_availability    GET  /api/v1/agent/availability
   3. create_service_request POST /api/v1/agent/retell/requests
        ▼
Aera creates, in one transaction: customer, service address,
(optional) equipment, a service request, its history event, an audit row
        ▼
Staff see the new request in the Aera staff app (Requests list)
        ▼
A dispatcher looks at the request and the preferred window,
and confirms a time with the customer
```

All three functions authenticate with one **agent key** that belongs to one shop. The key and the shop's agent number are paired: a key can only ever act for the shop whose agent number was dialled, and every mismatch returns the same `404` (see `retell-functions.md`).

## Honest wording — locked

What the agent actually does is **record a service request with a preferred time window**. It does not book anything. No appointment, hold or job is created; priority, price and budget are never set by the agent (the server refuses them).

Therefore, in every spoken line, in the prompt and in anything shown to a shop:

- The agent says it **has passed on a request and a preferred time** and that **the team will confirm** a time.
- The agent **NEVER says "booked", "scheduled", "confirmed", "reserved", "you're all set" or "see you on <day>"**, and never promises a visit, an arrival time, a price, or a callback deadline.
- The agent **speaks the request number only after a success** (`201`) **or a replay** (`200` with `replayed: true`). On any failure it says nothing that suggests the request was saved.

If a shop owner asks for "it should say it's booked": that is not an Aera capability today. It would need a real booking flow (holds, dispatcher confirmation) and is a new decision for Moiz, not a prompt tweak.

## What is in this folder

| File | Use it for |
|---|---|
| `retell-functions.md` | Exact URL, headers, parameters and responses for the three Retell custom functions |
| `agent-prompt.md` | The full Retell prompt/script, with the placeholders to fill per shop |
| `spoken-failures.md` | One honest spoken line per failure outcome, plus the exact triage lines (safety, urgent) |
| `runbook.md` | Plain-word human steps to put one shop live, plus the VERIFY checklist |
| `outbound-prompt.md` | Phase 3.5: the separate outbound quote follow-up script and outcome choice (read at commit `36b1668`) |
| `outbound-runbook.md` | Phase 3.5: list rules, exact endpoints, n8n/Retell dialing steps, stopping, warnings |

## Out of scope for this pack

Not described here: pricing, a call-log proof dashboard (Phase 3.4), any escalation beyond the staff notification (no phone call or paging), and any way for the agent to set a priority itself.

**Phase 3.3 (emergency triage) is in this pack.** The agent asks two fixed questions early, says exact safety lines for gas, CO, fire, smoke, sparking and flooding near electrics, and sends a `triage` level (`SAFETY` / `URGENT` / `NORMAL`). The server maps it to request priority, records it, and notifies staff (labelled `SAFETY CALL` or `URGENT`). It is a script followed by a language model, not a guarantee: see `runbook.md` "Known gaps" before describing it to a shop.
