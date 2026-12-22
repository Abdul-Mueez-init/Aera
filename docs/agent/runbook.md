# Runbook — put one shop's missed-call agent live

> Internal, plain words. For the person doing the done-for-you setup. Aera side read from code at commit `afaf93f`; Retell and carrier side is **VERIFY IN DASHBOARD / VERIFY WITH CARRIER** — nothing about them has been tested yet. Do the steps in order. Do not skip the test calls.
>
> **Never put the agent key** in this repo, a prompt, a chat, an email or a screenshot. It is shown once and cannot be recovered.

## Before you start — what you need

- The shop already has an Aera company, and you know its **company id** (UUID) or **slug**. (A shop is never named by its display name: names are not unique and a key for the wrong shop would route calls into the wrong account.)
- The shop's **business hours are filled in** in Aera (company setup). Without them the agent reports "no times available" (`NOT_CONFIGURED`) and offers no preferred time.
- A **Retell account** and permission to buy or import a phone number there.
- Access to the shop's **phone carrier account** (or someone who can ask the carrier to set up forwarding).
- Access to the **server** (backend runs on EC2, manual deploy) with its environment file, and permission to run the provisioning command there.
- The backend on the server is at commit `afaf93f` or later. (On the server: pull the latest, restart as usual. Do not guess the restart command; use the one already recorded in project notes.)

## Step 1 — Choose the Retell number

1. In Retell, buy or import the phone number the AI will answer on. Write it in international form: `+` then country code then digits, no spaces or brackets, e.g. `+15551234567`.
2. **This Retell number is the shop's "agent number" in Aera.** The same number is used in Step 2 and in the function URLs. If they differ by even one digit, every call is refused with a "Not found".
3. One Retell number serves **one shop**.

## Step 2 — Create the key and set the agent number (provisioning)

On the server, in the `backend/` folder, with the production environment loaded:

```text
pnpm exec tsx scripts/issue-agent-credential.ts --company <company-uuid> --phone +15551234567 --label "Retell main line"
```

(Use `--company-slug <slug>` instead of `--company <uuid>` if you know the slug.)

What happens:

1. The script **refuses to run** until you set `AERA_CONFIRM_DB_HOST` to the database host it prints. Read the host; if it is the database you mean, run again with `AERA_CONFIRM_DB_HOST=<that host>`. This protects against pointing at the wrong database by accident. Only the host name is printed, never the connection string.
2. It sets the shop's agent number (the `--phone` value) and issues a key.
3. It prints the key **once**, between `SAVE THIS KEY NOW` lines. Copy it **immediately** into your password manager. It is stored in Aera only as a hash; it cannot be shown again. If it is lost: revoke it (below) and issue a new one.
4. It refuses, and changes nothing, if: the number is not in `+digits` form; the company is cancelled; the company already has a **different** agent number (add `--replace-number` only if you mean to re-route its calls); another company already has that number; or the company already has 5 active keys.
5. If it says the number was set but issuing the key failed ("partial"), run the **same command again**.

Other commands:

```text
pnpm exec tsx scripts/issue-agent-credential.ts --company <uuid> --list          # prefixes, labels, dates; never a key
pnpm exec tsx scripts/issue-agent-credential.ts --revoke <credentialId>           # id comes from --list
```

Key rotation: issue a **second** key (up to 5 may be active), paste it into Retell, make one test call, then revoke the old one.

## Step 3 — Turn the agent API on

1. On the server, set `AGENT_API_ENABLED=true` in the backend's environment (it is off by default; with it off, none of the agent paths exist).
2. Restart the backend as usual.
3. Quick check from any terminal (replace the key; the `+` must be `%2B`):

```text
curl -s -H "Authorization: Bearer <KEY>" "https://api.quantixlabs.live/api/v1/agent/company?dialledNumber=%2B15551234567"
```

Expected: `{"data":{"name":"<shop name>","timezone":"<IANA zone>","state":"ACTIVE"}}`.

| You see | It means |
|---|---|
| `404` `NOT_FOUND` "Route not found" | the flag is not on (or the server was not restarted) |
| `401` `AGENT_AUTH_INVALID` | wrong, revoked or mistyped key |
| `404` `RESOURCE_NOT_FOUND` "Not found" | the number is not this key's shop agent number |
| `422` about `%2B` | the `+` was sent raw |

## Step 4 — Build the agent in Retell

1. Create the agent and paste the prompt from `agent-prompt.md` (filled placeholders: `[[SHOP_NAME]]`, `[[COUNTRY_CODE]]`, `[[VISIT_MINUTES]]`; replace `{{current_time}}` with Retell's real variable — **VERIFY IN DASHBOARD**).
2. Add the three custom functions exactly as in `retell-functions.md`: `lookup_shop`, `check_availability`, `create_service_request`.
3. In **each** function's header settings, add `Authorization: Bearer <KEY>` (paste the key here and nowhere else). For the POST also `Content-Type: application/json`.
4. For `create_service_request`, make sure the function sends the **full** `{name, args, call}` payload — **"args only" must be OFF** (**VERIFY IN DASHBOARD** how it is named).
5. Assign the Retell number from Step 1 to this agent for **inbound** calls.
6. Set the voice and language to taste. Do not add pricing or booking instructions to the prompt. Do not write your own safety or emergency wording: the approved safety lines are already in the prompt and in `spoken-failures.md`; change them only through Moiz.

## Step 5 — Test calls (do all of them)

1. **Retell's web test call (no real phone).** It has no phone numbers, so a request is refused on purpose with `422` ("call.to_number is required"). **That refusal is the expected, correct result** — it means the protection works. It is not a bug and not a failed test. It is still useful to confirm the greeting, `lookup_shop` and `check_availability` work. **VERIFY IN DASHBOARD** what the web call shows.
2. **Direct real-phone call.** From a mobile, call the **Retell number itself** (not the shop's number). Go through the whole script: give a name, an address, a problem, pick an offered window. Listen for: the agent never says "booked/confirmed/scheduled"; it reads times in the **shop's local time**; it speaks a request number only at the end.
3. **Check the result in the Aera staff app** (Requests list, logged in as owner or dispatcher): the new request is there, source Phone, status Submitted, with the right customer name, address, the issue text, the preferred window, and the customer's phone equal to the **mobile you called from**. If a unit type, make and model were all given, check that a unit record exists at the customer's address (where it is shown in the app was not checked for this pack). Check the window shown matches the window the agent said (converted into the shop's timezone).
4. **Forwarded real call (the real flow).** After Step 6, call the **shop's own number** from a mobile, let it ring unanswered, and let the carrier forward to Retell. Repeat the check in 3. **The caller number stored on the request must be the mobile you called from**, not the shop's own number and not a carrier number. If it is wrong, **stop: the shop does not go live** (see checklist item 5).
5. **Triage test calls** (Phase 3.3; do all, from a real phone, and listen to the whole call):
   - **Gas.** Say early in the call, or mid-sentence, that you smell gas. The agent must say the gas line at once, word for word, without finishing the greeting, without asking for details first, and without any arrival time. Say yes to the offer: it must take only name, address, city and one sentence, offer **no** windows, and speak a request number only after success. Then check in the staff app: request priority **Urgent**; and the staff notification (email/SMS/push, whichever is on) reads **SAFETY CALL**. Say no to the offer on a second call: **no** request must exist.
   - **Fire/smoke, sparking, and flooding near electrics.** One short call each: the matching line, word for word.
   - **Urgent but safe.** Answer yes to "no heat while freezing" at the second early question: the agent says the urgent line, offers the **earliest** windows first, never promises a time; the request is priority **Urgent** and the notification reads **URGENT**.
   - **Normal.** Answer no to both questions: priority is unchanged (Normal) and the notification has no label.
   - **Failure during a SAFETY call.** Temporarily use a wrong key: the agent must say the 911 line, not the ordinary line.
   - **Nothing sounds like a promise** on any of these calls ("booked", "on the way", a time, "within the hour").
6. **Failure checks** (quick): a call from a withheld/hidden caller ID should end with the "can't see the number" line and **no** request in the staff app. Wrong key (temporarily): the agent says the "couldn't confirm" line and no request appears.

## Step 6 — Carrier forwarding (missed calls → Retell)

1. Ask the shop's carrier (or use the carrier's own account page) to forward calls to the Retell number **when unanswered and when busy** ("conditional forwarding": no-answer / busy), not "all calls". Which codes or menus do this differs per carrier and per country; this pack does not list codes — **VERIFY WITH CARRIER**.
2. Set the ring time before forwarding to the shop's wish (long enough for staff to answer, short enough that callers do not give up). **VERIFY WITH CARRIER** the options.
3. Test with Step 5.4. Ring, no answer, forwards to Retell, agent answers.
4. **Rollback is instant:** turn forwarding off at the carrier and calls ring as before. Nothing in Aera needs to change.

## Step 7 — Go-live checklist (all must be yes)

- [ ] Shop business hours are filled in.
- [ ] Key issued and stored in the password manager; shown nowhere else.
- [ ] `AGENT_API_ENABLED=true` on the server, backend restarted, `curl` check passes.
- [ ] Prompt pasted with placeholders filled; no key in the prompt.
- [ ] All three functions have the header; POST sends the **full envelope**.
- [ ] Direct real-phone test: request visible in the staff app, details correct, phone number correct.
- [ ] **Forwarded** real test: caller number on the request is the caller's real number (item 5 below).
- [ ] Times spoken are in the shop's timezone and match the window shown on the request (item 10).
- [ ] The agent never said "booked / scheduled / confirmed".
- [ ] All triage test calls in Step 5.5 passed, including the notification label and the priority shown in the staff app.
- [ ] **Moiz has approved the safety wording** in `spoken-failures.md` section "Triage lines".
- [ ] The shop owner has been told, in plain words: the phone assistant gives the caller the safety line and notifies the team, **but it is not an emergency service, it can miss a danger, and a notification may not be read for hours**.
- [ ] A hidden-number test ends with no request and the honest line.
- [ ] The shop owner knows: requests from the agent appear in their Requests list; a person must confirm a time with the caller; **the agent does not book**.
- [ ] Someone at the shop knows how to switch forwarding off.

## Checklist — Retell and carrier behaviours that are NOT verified

Each is a recollection of documentation, not a tested fact. Do them with a real test call and write the result next to the item (date, what you saw).

| # | Behaviour the integration relies on | How to check | Result |
|---|---|---|---|
| 1 | The POST body is `{name, args, call}` and `call` has fields spelled exactly `call_id`, `from_number`, `to_number` for a phone call | Retell's call/function logs for the test call, or temporarily point a function at a request-inspection URL you control (never send the real key there) | ☐ |
| 2 | `from_number` / `to_number` are already E.164 (`+` and digits) | same | ☐ |
| 3 | "Payload: args only" exists, is OFF by default or can be turned OFF, and with it OFF the full envelope is sent | function settings; the test call in Step 5.2 creates a request only if so | ☐ |
| 4 | A non-2xx response **and its JSON body** reach the model (so it can pick the right spoken line). If only a generic "function failed" reaches it, all failures fall back to the single "couldn't confirm" line | force a failure (e.g. hidden caller ID; wrong key briefly) and listen to the agent | ☐ |
| 5 | On a **forwarded** call `from_number` is the **original caller's** number, and `to_number` is the Retell number. If the carrier replaces the caller number (with the shop's own number or a carrier number) the wrong phone is stored on the customer, and Aera cannot detect it | Step 5.4 test from a known mobile; compare with the staff app | ☐ |
| 6 | Dynamic variables: name of the "current date/time" variable, and whether it includes the timezone; whether variables work inside function URLs (the pack avoids needing this by hard-coding the number in the URL) | prompt/variables docs and a test call | ☐ |
| 7 | A GET function sends its model parameters as a query string, and keeps a query string already written in the URL; `+` is sent as `%2B` (not raw, not double-encoded) | check the request in the Aera server logs for the 422 messages; the Step 3 curl proves the server side | ☐ |
| 8 | Whether Retell **retries** a failed or timed-out function call (safe either way — same call id and same content replays) | Retell docs / logs | ☐ |
| 9 | How long a function may take before Retell gives up, and what the model is told on timeout | function settings; a deliberately slow case if possible | ☐ |
| 10 | The model converts UTC windows into the shop's timezone correctly, including the date, on every offer | at least 3 test calls across different days, one near midnight local time; compare spoken time with the window on the staff-app request | ☐ |
| 11 | The model never speaks a request number before the success result, and never says booked/scheduled/confirmed | listen to every test call | ☐ |
| 12 | The model sends no extra keys in `args` and leaves out optional fields it was not told (empty or `null` are tolerated; unknown keys are refused with a `422` naming the key) | server `422` messages during testing | ☐ |
| 13 | `call.call_id` is ≤ 128 characters | any call log | ☐ |
| 14 | A web test call really has no phone numbers (so the `422` in Step 5.1 is the expected result) | Step 5.1 | ☐ |
| 15 | The model says the **exact** safety line for gas / CO, fire or smoke, and sparking or flooding near electrics — also when the caller raises it before the greeting is finished or mid-intake, and also when the caller is unsure ("I think I smell gas") | Step 5.5, at least 3 calls per line with different wording | ☐ |
| 16 | After a safety line the model does not continue the intake, does not offer windows, and does not promise an arrival | listen to every safety call | ☐ |
| 17 | The model fills `triage` correctly: `SAFETY` only after a safety line, `URGENT` only after a yes to question 2, `NORMAL` otherwise; never another value | server `Agent write` log lines show `triage`; any `422` naming `triage` | ☐ |
| 18 | The model asks the two early questions on every call, before the caller's name, and does not skip them when the caller is in a hurry | listen to every call | ☐ |

## What to look at in Aera when something is wrong

- A request that should exist is missing: first look at the agent's spoken line (`spoken-failures.md`), then the server log lines `Agent write` (success), `Agent request created`, or the error. Logs hold identifiers and outcomes only — never the call transcript or caller details.
- "Not found" on every call: the Retell number and the shop's agent number differ; run `--list` and compare to the Retell number digit by digit.
- Every call fails with `call.to_number is required`: "args only" is on, or it is a web test call.
- Calls stop working at once: key revoked, or `AGENT_API_ENABLED` turned off, or the shop was cancelled (`COMPANY_CANCELLED`).
- Too many requests: a shop is limited to 100 agent-created requests per rolling 24 hours, and 20 writes per minute per key.

## Known gaps (not covered by this pack — raise them, do not paper over them)

1. **Emergency handling is partial, and only as good as the language model.** (Phase 3.3.) The agent asks fixed safety questions, says fixed safety lines, marks the request URGENT and notifies the team. What this does **not** do:
   - It cannot be verified that the model recognised a danger or said the line; no code checks the call. A missed or mis-heard mention is handled like a normal call.
   - **A notification is not an escalation.** The team is notified through the existing in-app, email, SMS and push channels (new-request event, to owners and dispatchers only). Those depend on the notification flags being on and on the server process running, delivery runs in a single server process, and nobody is guaranteed to read it at night. No phone call, no on-call rota, no paging.
   - Aera never sends anyone to the caller. The caller is told to leave and call 911 / the gas company; the shop decides what to do next.
   - The safety wording is a plain-language script, not legal or safety-certified advice, until Moiz approves it and it is reviewed against the shop's local rules.
   - Cases not on the list (a smell the caller cannot name, an alarm of a kind not listed, a caller who does not speak the language) are not covered.
   Do not sell this as an emergency service.
2. **The preferred window is not checked by the server.** Aera stores whatever valid window the agent sends. "Only real windows" is enforced by the prompt, not by code.
3. **Local time is done by the language model.** The server returns UTC plus the timezone name only (item 10).
4. **Caller number under forwarding** depends on the carrier (item 5).
5. **The agent cannot take a spoken phone number** and the server refuses any model-supplied one; a caller with a hidden number cannot be served.
6. **Older docs disagree.** `docs/phases.md` task 3.2 says "*a missed call becomes a booked job*"; the locked wording and the code are "a request with a preferred window; a dispatcher confirms". `docs/architecture.md` still says nothing of the integration exists and `docs/schema.md` still says there is no Equipment model. This pack follows the code.
7. **Production flag states and the live Retell side were not inspected** in preparing this pack.
