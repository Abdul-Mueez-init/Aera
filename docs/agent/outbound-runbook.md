# Runbook — quote follow-up calls (outbound, Phase 3.5)

> [!CAUTION]
> ## Read all three before anything else
> 1. **US customers: do not call until the shop has confirmed its consent basis with a lawyer.** Our reading (not legal advice): under the TCPA an AI voice is an "artificial voice", so calls need prior express consent, and a sales call may need **written** consent. Calling hours, do-not-call lists, caller identification, opt-out and state law also apply. **A phone number on file is not proof of consent.** Aera records no consent and checks none.
> 2. **Turning the flag off does not stop calls already planned.** `AGENT_FOLLOW_UP_ENABLED=false` (plus restart) only stops **new** lists. A list n8n already fetched can still be called. **Stop the dialer too.**
> 3. **Every limit depends on outcomes being posted.** A call that is dialled and not reported does not count, and the same person can be listed again.

> Internal, plain words. Aera side read from code at commit `36b1668`: `backend/src/modules/agent/agent.follow-up.service.ts` and `agent.routes.ts`. Retell and n8n statements are **VERIFY IN DASHBOARD** and untested. Script: `outbound-prompt.md`.

## Who does what

Aera lists who may be called and records what happened. **Aera never dials**, holds no Retell key and has no scheduler. n8n runs the schedule, Retell makes the call.

## Who is on the list (rules as coded)

- The quote is `SENT`, not expired, and was sent at least **72 hours** ago. Change orders are excluded.
- The customer is active (archived or deleted customers are excluded).
- Fewer than **2** recorded attempts on the quote. Every outcome counts, including `NO_ANSWER`.
- No recorded attempt on the quote or the phone number in the last **72 hours**, counted from when Aera **recorded** it.
- `INTERESTED`, `DECLINED` and `WRONG_NUMBER` stop that quote.
- `WRONG_NUMBER` also blocks **that number** for all the shop's quotes. A corrected number can be listed again for the customer's **other** quotes.
- `DO_NOT_CALL` blocks **that customer and that number** for all the shop's quotes. There is no undo in the API.
- One quote per number per list, longest waiting first, at most **50** per list.
- Numbers are compared by their last 10 digits.

**Phone format.** A stored number in `+digits` form (E.164) is used after removing spaces, dots, dashes and brackets. `+1` is added only to a 10-digit number starting 2–9 when the customer has at least one address and **all** are in US or CA. No other country code is guessed. Anything else is left off and counted in `skippedNoUsablePhone`: fix those numbers in Aera.

**No outcome changes the quote.** A `DECLINED` call leaves it `SENT`; staff must update it themselves.

**Not excluded (check by hand):** the code does not look at the job or service request behind a quote, so a `SENT` quote on a **cancelled job or request can still be listed**. A draft revision that has not been sent also leaves the old quote listed.

## Setup

1. Finish the inbound setup in `runbook.md` steps 1–3.
2. Issue a **separate key** for n8n with the same script (`--label "n8n outbound"`, same `--phone`). Outcomes and inbound requests then have separate 20-writes-per-minute limits, and either key can be revoked alone. Keep it in n8n credentials only.
3. In the server environment set `AGENT_API_ENABLED=true` **and** `AGENT_FOLLOW_UP_ENABLED=true` (default `false`), then restart.
4. Create the outbound Retell agent from `outbound-prompt.md`. **VERIFY IN DASHBOARD** that the shop's number may place outbound calls.

## Exact endpoints

Base: `https://api.quantixlabs.live/api/v1/agent`. Header on both: `Authorization: Bearer <KEY>`. Neither returns a price or total.

### Shop name and timezone

`GET /company?dialledNumber=%2B15551234567` — see `retell-functions.md` section 1.

### 1. Fetch the list

```text
GET /quote-follow-ups?dialledNumber=%2B15551234567
```

`dialledNumber` is the shop's agent number and the only allowed parameter. Send `+` as `%2B`.

```json
{
  "data": {
    "state": "ACTIVE",
    "quotes": [
      {
        "quoteId": "3f2b8c1e-5d4a-4b7e-9a11-2c6f0d8e7a90",
        "customerFirstName": "Dana",
        "phone": "+15557654321",
        "quoteAgeDays": 5,
        "attemptCount": 0
      }
    ],
    "skippedNoUsablePhone": 0
  }
}
```

A cancelled shop gets `"state": "CANCELLED"` and an empty list.

### 2. Post the outcome

```text
POST /quote-follow-ups/outcomes
Content-Type: application/json
```

```json
{
  "dialledNumber": "+15551234567",
  "quoteId": "3f2b8c1e-5d4a-4b7e-9a11-2c6f0d8e7a90",
  "callId": "retell-call-id",
  "outcome": "NO_ANSWER",
  "note": "Voicemail"
}
```

- `outcome`: `INTERESTED`, `DECLINED`, `CALLBACK_LATER`, `NO_ANSWER`, `WRONG_NUMBER` or `DO_NOT_CALL`.
- `callId`: 1–128 characters, one per call, unique within the shop.
- `note`: optional, up to 500 characters. Leave the key out rather than sending `null`. Staff see it and it is in the data export, so no prices or sensitive details.
- Any other key is refused with `422`.

Answer: `201` with `{"data":{"quoteId":"…","outcome":"NO_ANSWER","replayed":false}}`. Sending the **same** `callId`, `quoteId`, `outcome` and `note` again gives `200` with `"replayed": true` and records nothing new.

**Late outcomes are recorded**: any quote of this shop that was ever sent is accepted, even if since approved, declined, expired or past 2 attempts.

### Errors

| You see | Meaning | Do |
|---|---|---|
| `401 AGENT_AUTH_INVALID` | wrong or revoked key | stop, fix the key, resend |
| `404 NOT_FOUND` "Route not found" | agent API off, or (list only) follow-up flag off | stop dialling; check flags |
| `404 RESOURCE_NOT_FOUND` | wrong shop number, or (outcome) quote unknown or never sent | stop, check the values |
| `403 COMPANY_CANCELLED` | shop cancelled; outcomes refused | stop; keep the outcome outside Aera |
| `422 VALIDATION_FAILED` | bad or extra field | fix the request, resend |
| `422 AGENT_CALL_ID_REUSED` | same `callId`, different content | resend the original body; do not invent a new id to force it |
| `429 RATE_LIMITED` (60 reads, 20 writes per minute per key) | too fast | wait a minute, resend |
| `5xx` or timeout | unknown whether recorded | resend the identical body |

## The n8n run (every step, in order)

1. **One run at a time.** Two overlapping runs can fetch the same list and call people twice. Set the workflow so a new run cannot start while one is active. **VERIFY IN DASHBOARD** how; a schedule alone may not prevent overlap. Never run a manual test beside the schedule.
2. **Stop if any earlier outcome is still unposted.** Send those first.
3. **Check calling hours.** Aera enforces none and returns no customer timezone. Suggested starting window: weekdays 10:00–18:00 in the shop's timezone, narrowed to what the lawyer approves. The legal hours go by the **customer's** local time, so do not call where that is unknown. Check the clock before **each** call, not only at the start.
4. **Fetch the list** fresh. Never reuse or store it for a later run.
5. **Call one at a time.** For each entry, start a Retell call from the shop's number to `phone`, with the outbound agent and `{{customer_first_name}}`; carry `quoteId` with the call. **VERIFY IN DASHBOARD:** the create-phone-call request and field names, and whether an idempotency key is available to stop a retry placing a second call.
6. **Never auto-retry a dial** when you do not know whether it rang.
7. **Wait for the call to end**, then pick the outcome using the table in `outbound-prompt.md`. **VERIFY IN DASHBOARD** which Retell event carries the result.
8. **Post an outcome for EVERY call**, including no answer, busy, voicemail, failed or rejected calls (`NO_ANSWER`). Use Retell's call id as `callId`; if none was issued, make one such as `nocall-<quoteId>-<run id>`. Save the body before sending and resend it **unchanged** until you get `200` or `201`.
9. **Tell the shop** about every `INTERESTED`, `CALLBACK_LATER` and safety mention (message or email from n8n). **Aera sends no notification for follow-up outcomes.** The script tells the caller it will pass this on, so this step is required.
10. **If calls fail for a system reason** (bad Retell key, no number, outage), end the run after posting that one outcome. Each `NO_ANSWER` uses up one of the two attempts.

`CALLBACK_LATER` schedules nothing. The quote may be listed again after 72 hours if it has attempts left.

## Stopping

1. Deactivate the n8n workflow and end any running execution.
2. Cancel queued or in-progress calls in Retell (**VERIFY IN DASHBOARD**).
3. Set `AGENT_FOLLOW_UP_ENABLED=false` and restart.
4. Still post outcomes for calls already made. Keep `AGENT_API_ENABLED=true` and the key valid until they are in: outcome recording stays open with the follow-up flag off, but **not** with the agent API off, the key revoked or the shop cancelled.

## A customer asks to stop by another route

A call back to the shop, a text or an email is **not** recorded automatically, and the missed-call agent does not handle it. The staff app has no do-not-call button. Post `DO_NOT_CALL` yourself the same day with `curl`, the body above, any sent quote of that customer (ids are in the data export) and a new `callId` such as `manual-2026-12-22-01`. Check first that the customer's phone in Aera is the number to block: the block uses the stored number at the time of posting.

## Where staff see results

Quote detail shows the follow-up history to owner and dispatcher: outcome, note and the time Aera **recorded** it (not the dial time), newest first, up to 20. The data export includes follow-up attempts.

## Before the first real call

- [ ] The shop has written down its consent basis, confirmed by a lawyer, and who may be called.
- [ ] Callbacks, state rules, call recording notice and do-not-call registry checks are covered in that advice.
- [ ] Because the list cannot be filtered by consent, **every** entry has been checked against the consented numbers before dialling (an allow-list step in n8n that posts nothing for numbers never dialled).
- [ ] Test calls to our own phones only, one per outcome, each visible on the quote.
- [ ] A `DO_NOT_CALL` test removes the number from the next list.
- [ ] Overlap and stop steps tried once.
- [ ] The agent never said a price in any test call.

## Verify in dashboard

| # | To check | Result |
|---|---|---|
| 1 | Outbound calling is enabled for the number and caller ID shows it | ☐ |
| 2 | Create-call fields, per-call variables, carrying `quoteId`, idempotency key | ☐ |
| 3 | How call end, no answer, busy, voicemail and failure are reported | ☐ |
| 4 | How the structured outcome is returned, and its accuracy on stop requests | ☐ |
| 5 | Voicemail detection hangs up without a message | ☐ |
| 6 | n8n prevents overlapping runs and survives a restart with unposted outcomes | ☐ |
| 7 | How to cancel queued or live calls | ☐ |

The allow-list step leaves unconsented entries unreported, so they stay listed and, past 50, can crowd out others. Aera has no consent field to filter on; that would be a code change and a new decision.
