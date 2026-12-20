# Spoken failures — one honest line per outcome

> Internal. **This file is the master** for what the agent says when something goes wrong; `agent-prompt.md` carries a copy. Change a line in both.
>
> **Triage lines (Phase 3.3) are in the section at the end of this file.** They are not failures, but they must be word-for-word, so this file is their master too.
>
> **Rule for every line:** it never says or implies that a request was saved, sent, recorded or booked, and never gives a request number. The only exception in spirit is the call-id-reuse line, which has to refer to the fact that a request was already sent earlier on this call; even it says nothing about what was saved and gives no number.
>
> Aera side (codes, statuses) read from code at commit `afaf93f`. How Retell shows these outcomes to the model is **VERIFY IN DASHBOARD** (see `runbook.md`, checklist item 4). Until that is checked, the "function failed, no body" row is the safe fallback for every row.

Shop name below is `[[SHOP_NAME]]`.

| # | Outcome | How it shows up | Line the agent says | Agent then |
|---|---|---|---|---|
| 1 | **Shop hours not set up** | `GET /availability` → `200`, `data.status = "NOT_CONFIGURED"`, `windows: []` | "I can't see the shop's open times at the moment, so I can't suggest a time. I can still take your details and pass them on without a preferred time." | Carries on, sends **no** `preferredWindow` |
| 2 | **Shop cancelled / closed** | `GET /company` or `/availability` → `data.state = "CANCELLED"`; or `POST` → `403 COMPANY_CANCELLED` | "I'm sorry, [[SHOP_NAME]] isn't taking new requests through this line right now, so I can't take your details. Please contact the shop directly." | Ends the call. Collects nothing if known at the start |
| 3a | **Daily limit** (100 agent requests per shop in 24 h) | `429 AGENT_DAILY_LIMIT` | "I'm not able to take new requests on this line right now, and I haven't recorded yours. Please try again later or contact the shop directly." | Ends the call. **No retry** (it will not clear soon) |
| 3b | **Too many requests in a minute** (20 writes/min per key, 60 reads/min, per-IP limit) | `429 RATE_LIMITED` | First: retry **once**, same details, after a short pause. If it fails again: "I haven't been able to send your request yet. Please try calling again in a little while, or contact the shop directly." | Ends the call |
| 4 | **A detail was refused** | `422 VALIDATION_FAILED`; `error.message` lists each problem as `path: reason` | Ask only for that detail again: "Sorry, I didn't get your <detail> properly. Could you tell me again?" (see field table below) | One corrected attempt, then use line 9 |
| 5 | **Caller's number unavailable** | `422 AGENT_CALLER_NUMBER_UNAVAILABLE` (`call.from_number` missing, withheld, "unknown", or not E.164) | "I can't see the number you're calling from, so I can't send a request from this call, and nothing has been recorded. Please call back from a number that shows, or contact the shop directly." | Ends the call. **No retry**, and the agent must **not** ask the caller to speak a number — Aera never accepts a number from the model |
| 6 | **Call id already used for a different request** | `422 AGENT_CALL_ID_REUSED` | "I'm not able to send a second or changed request on the same call. Please tell the shop about any change when you hear from them, or contact them directly." | Ends the topic; **no retry**. No number spoken |
| 7a | **Key rejected** | `401 AGENT_AUTH_INVALID` | "I couldn't confirm that your request went through. To be safe, please contact [[SHOP_NAME]] directly." | **No retry.** Operator problem (bad/revoked key): see runbook |
| 7b | **Number not recognised** | `404 RESOURCE_NOT_FOUND` "Not found" | same as 7a | **No retry.** Operator problem: the Retell number is not this key's shop agent number |
| 7c | **Server fault** | `5xx` (e.g. `500 INTERNAL_SERVER_ERROR`) | same as 7a, after **one** identical retry | Ends the call |
| 8 | **Function failed, no body** (timeout, network error, Retell gives the model only "failed") | no usable response | same as 7a, after **one** identical retry | Ends the call |
| 9 | **Anything else / not understood** | any other status, or a body the agent cannot read | same as 7a | Ends the call |

**The line used for 7, 8 and 9 on purpose does not say "it failed" or "it did not save".** In rows 7c and 8 (timeout, no body) the request may in fact have been created just before the connection broke; the agent cannot know. "I couldn't confirm that your request went through" is true in all of them, and it sends the caller to the shop rather than leaving them waiting for a call.

## Why a retry is safe in rows 3b, 7c, 8

The call id is the idempotency key. Retrying with **exactly the same details** either creates the request (first time) or returns the original answer (`200`, `replayed: true`, with the original request number — the agent then uses the success line). Retrying with **changed** details after a success returns `AGENT_CALL_ID_REUSED` (row 6).

## Row 4 — which detail to ask for again

`error.message` names the field by path. Map it like this (the agent never reads the path or reason aloud):

| Path in the message starts with | Agent asks again for |
|---|---|
| `caller.firstName`, `caller.lastName` | the caller's name |
| `address.line1` | street number and street name |
| `address.city` | the city |
| `address.countryCode` | the country (as a place name; the agent converts it) |
| `address.line2`, `address.region`, `address.postalCode` | that one optional item, or leaves it out |
| `triage` | the agent's own mistake, never the caller's: send the same request again once with `triage` set to exactly `SAFETY`, `URGENT` or `NORMAL` (the higher if unsure). **Never drop the field to get past the error.** |
| `issue.summary`, `issue.description`, `issue.category` | usually the agent's own fault (too long or empty): shorten or restate from what the caller said; only ask the caller if they gave nothing |
| `preferredWindow` | re-offer windows, or send no preferred time |
| `unit.*` | drop the unit details |
| `body`, `args`, `call.to_number`, or an **unrecognised key** | not the caller's fault and not fixable by asking: use row 9 and tell the operator (these mean misconfiguration, e.g. "args only" payload is on, or a web test call) |

## The success lines (for completeness; not failures)

| Outcome | Line |
|---|---|
| `201`, with a preferred window | "I've passed your request and your preferred time on to the team. Your request number is <number>. They'll confirm a time with you." |
| `201`, no preferred window | "I've passed your request on to the team. Your request number is <number>. They'll be in touch to arrange a time." |
| `200` with `replayed: true` | "Your request from this call has already been passed on. The request number is <number>." |

The agent never says "booked", "scheduled" or "confirmed" in any of them, and says the number only in these three.

## Triage lines (Phase 3.3) — word for word

> Moiz to approve this wording before any shop goes live. The agent says these lines exactly; it adds nothing to them and never explains them. It never says "emergency", never diagnoses, never says anyone is on the way, and never gives a time.

**A. SAFETY lines** — said immediately, at any moment, the instant the caller mentions the matching sign (a "maybe" counts). Nothing else is said first. Before the line: no greeting finish, no questions, no availability.

| Caller mentions | Line |
|---|---|
| Gas smell; carbon monoxide alarm or symptoms | "Please leave the building right now and take everyone with you. Don't switch anything on or off and don't use any flames. Once you are outside, call 911 or your gas company's emergency number. Please do that before anything else — it is more important than this call." |
| Fire, smoke or a burning smell | "Please get everyone out of the building right now and call 911 from outside. Don't go back inside for anything. That is more important than this call." |
| Sparking, electrical burning, flooding near electrics | "Please keep away from it, don't touch any water or electrical equipment, and leave the building if it is safe to. If anyone is in danger, or you see fire or smoke, call 911 now. That is more important than this call." |

**B. After a SAFETY line**

| Situation | Line / action |
|---|---|
| Offer (once, after the caller has answered the safety line) | "If you'd like, once you're safe I can pass an urgent request on to the team. Would you like me to?" |
| Caller says no, ends the call, or does not answer | "Please stay safe." End the call. **No request is created.** |
| Caller says yes | Collect only name, street address, city and one sentence of what they said. No unit, no window, no `check_availability`. Read back once. `create_service_request` once with `triage: "SAFETY"`. |
| `201` (or `200` replayed) | "I've passed this on to the team as urgent. Your request number is <number>. I can't say when someone will be in touch, but the team will contact you as soon as they can. Please stay safe, and call 911 if anything changes." |
| **Any** failure during a SAFETY call (after the one allowed identical retry) | "I couldn't confirm that your request went through. Please call 911 first if anyone is in danger, and then contact [[SHOP_NAME]] directly." — this replaces rows 7a, 7b, 7c, 8 and 9 for SAFETY calls. Rows 3a, 3b, 5 and 6 keep their own lines, each followed by: "If anyone is in danger, please call 911." |

**C. Early questions** (asked after the caller agrees to give details, before the name; the two questions are asked one at a time, never explained)

1. "Before I take your details: are you smelling gas, is a carbon monoxide alarm going off, or is there any smoke, fire, sparking, or water near electrical equipment?" — yes to anything → the matching SAFETY line.
2. "Is it one of these: no heat while it is freezing where you are; no cooling in extreme heat with an elderly person, a baby, or someone with a medical need at home; a burst pipe; or sewage backing up into the home?" — yes to any → URGENT.

**D. URGENT lines**

| Situation | Line |
|---|---|
| After question 2 is answered yes (once) | "Thank you. I'll mark your request as urgent and ask for the earliest time. I can't promise a time, but the team will confirm one with you." |
| `201` (or `200` replayed), with a preferred window | "I've passed your request on to the team as urgent, with your preferred time. Your request number is <number>. They'll confirm a time with you." |
| `201` (or `200` replayed), no preferred window | "I've passed your request on to the team as urgent. Your request number is <number>. They'll be in touch to arrange a time." |

URGENT failures use the ordinary failure lines above (rows 1–9).

**E. `triage` refused (`422`, message names `triage`)** — the agent's own mistake. It sends the identical request once more with `triage` set to exactly `SAFETY`, `URGENT` or `NORMAL`. It never leaves the field out to get past the error, and says nothing to the caller about it.
