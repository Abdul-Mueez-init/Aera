# Retell custom functions — exact contract

> Internal. Aera side read from code at commit `afaf93f`. Retell side is **VERIFY IN DASHBOARD** wherever marked. Placeholders in `[[DOUBLE SQUARE BRACKETS]]` are filled per shop at setup; `{{double braces}}` are Retell variables and are themselves **VERIFY IN DASHBOARD**.

## 0. Common to all three functions

| Item | Value |
|---|---|
| Base URL | `https://api.quantixlabs.live/api/v1/agent` (production API host as recorded in the project docs; confirm it for the shop's environment) |
| Auth header | `Authorization: Bearer [[AGENT_KEY]]` |
| Key format | `aera_agent_` followed by exactly 43 characters of `A–Z a–z 0–9 _ -`. Anything else is rejected before any lookup. |
| Where the key lives | **Only** in the Retell function header configuration (and the operator's password manager). **Never** in this repo, in a prompt, in a ticket, in chat, or in a screenshot. Do not put it in the prompt text: the model must not be able to read it. |
| Body type (POST) | `Content-Type: application/json`, body ≤ 1 MB |
| Caching | Every response carries `Cache-Control: no-store` |
| Feature flag | The whole `/api/v1/agent` tree exists only when `AGENT_API_ENABLED=true` on the server. With the flag off, every path answers `404 NOT_FOUND`, never `AGENT_AUTH_INVALID` — see "How to tell flag-off from wrong-number" below. |
| Rate limits | 300 requests/min per IP before authentication (Retell calls from shared IPs), then **60 reads/min** and **20 writes/min per key** |
| Daily cap | **100 agent-created requests per shop per rolling 24 h** (`429 AGENT_DAILY_LIMIT`) |

**Error body (all errors, from `common/errors.ts`):**

```json
{ "error": { "code": "VALIDATION_FAILED", "message": "address.city: Invalid input: expected string, received undefined" }, "requestId": "…" }
```

`COMPANY_CANCELLED` additionally carries `"data": { "state": "CANCELLED", "cancelledAt": "…" }`.

**The shop's number.** One Retell agent serves one shop, and the number that agent answers on is the shop's **agent number** stored in Aera (set by the provisioning script, see `runbook.md`). Throughout, `[[AGENT_NUMBER]]` means that number in E.164 (`+` then digits, e.g. `+15551234567`). Aera does **not** reformat numbers: `(555) 123-4567` or `555-123-4567` is refused.

**How to tell flag-off from wrong-number.** Wrong key: `401 AGENT_AUTH_INVALID`. Right key, wrong or unowned number: `404 RESOURCE_NOT_FOUND` "Not found" (identical for "another shop's number", "nobody's number" and "this shop has no agent number set", on purpose). Flag off: `404 NOT_FOUND` "Route not found", the app's answer for any path that does not exist. If a good key gets `404 NOT_FOUND` on every call, check `AGENT_API_ENABLED` first.

---

## 1. `lookup_shop` — `GET /company`

Purpose: get the shop's display name, its **IANA timezone** and whether it is accepting work.

**Request**

```text
GET https://api.quantixlabs.live/api/v1/agent/company?dialledNumber=%2B[[AGENT_NUMBER_DIGITS]]
Authorization: Bearer [[AGENT_KEY]]
```

- `dialledNumber` is required and is the **only** allowed parameter. The `+` **must be sent as `%2B`**: a raw `+` in a URL query is read as a space and the number is then refused (`422`, "must be in E.164 format … percent-encode the + as %2B").
- Any other query parameter → `422` (the schema is strict on purpose).

**Success `200`**

```json
{ "data": { "name": "Cool Air Services", "timezone": "America/Chicago", "state": "ACTIVE" } }
```

- `state` is `ACTIVE` or `CANCELLED`. `CANCELLED` means the shop takes no new work: reads still answer, but creating a request returns `403 COMPANY_CANCELLED`.
- `timezone` is what every time spoken to the caller is converted into.
- Nothing else is returned: no prices, no staff, no customer data.

**Retell configuration (all VERIFY IN DASHBOARD)**

| Setting | Value |
|---|---|
| Function name | `lookup_shop` |
| Description for the model | "Look up the shop's name, local timezone and whether it is accepting requests. Call once, at the start of the call." |
| Method / URL | `GET` / URL above, with the number **hard-coded** into the URL for this shop's agent (preferred: no variable to go wrong) |
| Parameters (model-filled) | none |
| Header | `Authorization: Bearer [[AGENT_KEY]]` |
| Speak during execution | off, or a short filler such as "One moment" |

**VERIFY IN DASHBOARD:** that Retell sends a GET with no parameters and no body when the parameter schema is empty, and that a query string written into the URL is sent exactly as typed (including `%2B`, not double-encoded to `%252B`).

---

## 2. `check_availability` — `GET /availability`

Purpose: get a short list of **real** free windows to offer. It is a hint of the earliest free windows, not a reservation; nothing is held.

**Request**

```text
GET https://api.quantixlabs.live/api/v1/agent/availability
    ?dialledNumber=%2B[[AGENT_NUMBER_DIGITS]]
    &startsAt=2026-12-21T08:00:00-06:00
    &endsAt=2026-12-28T18:00:00-06:00
    &durationMinutes=[[VISIT_MINUTES]]
Authorization: Bearer [[AGENT_KEY]]
```

(Line breaks above are for reading only; it is one URL.)

| Parameter | Rule (from `agent.routes.ts` / `agent.service.ts`) |
|---|---|
| `dialledNumber` | Required. E.164, `+` sent as `%2B`. Must be this key's shop. |
| `startsAt`, `endsAt` | Required. ISO-8601 date-time **with an offset** (`Z` or `±hh:mm`). A date without a time, or a time without an offset, is `422`. `endsAt` must be after `startsAt`, and the range must be **at most 14 days**. |
| `durationMinutes` | Required. Whole number, **15 to 480**. Strings of digits are accepted. Use the shop's standard visit length (`[[VISIT_MINUTES]]`, default `60`). The agent does not choose a service type: there is no service filter. |
| anything else | `422` — notably **`serviceId` is refused**, not ignored. |

**Success `200`**

```json
{
  "data": {
    "status": "OK",
    "state": "ACTIVE",
    "windows": [
      { "startsAt": "2026-12-21T15:00:00.000Z", "endsAt": "2026-12-21T17:00:00.000Z" }
    ]
  }
}
```

- **Windows are in UTC** (`…Z`). Before saying anything out loud the agent **must convert each one to the shop's timezone** from `lookup_shop` (e.g. `15:00Z` in `America/Chicago` in December is 9:00 AM). Never read UTC times to the caller.
- At most **20** windows, only windows that start in the future, as computed by the existing availability engine.
- `status: "NOT_CONFIGURED"` with `windows: []` means the shop has not finished setting up **business hours**. The agent must not invent times (see `spoken-failures.md`).
- `state: "CANCELLED"` always comes with `windows: []`.
- An empty `windows` list with `status: "OK"` simply means nothing is free in the range asked about.

**Retell configuration (VERIFY IN DASHBOARD)**

| Setting | Value |
|---|---|
| Function name | `check_availability` |
| Description for the model | "Get the shop's next free visit windows. Use only to offer the caller real preferred times. Times returned are UTC." |
| Method / URL | `GET`, with `dialledNumber` fixed in the URL (**Option A**, preferred) |
| Parameters (model-filled) | see schema below |
| Header | `Authorization: Bearer [[AGENT_KEY]]` |

Parameter schema, **Option A** (number fixed in the URL):

```json
{
  "type": "object",
  "properties": {
    "startsAt": {
      "type": "string",
      "description": "Start of the range to search, ISO-8601 WITH a UTC offset, e.g. 2026-12-21T08:00:00-06:00. Must not be in the past. Use the shop's timezone offset."
    },
    "endsAt": {
      "type": "string",
      "description": "End of the range, ISO-8601 WITH a UTC offset. At most 14 days after startsAt."
    },
    "durationMinutes": {
      "type": "integer",
      "description": "Visit length in minutes, 15 to 480. Always use [[VISIT_MINUTES]]."
    }
  },
  "required": ["startsAt", "endsAt", "durationMinutes"]
}
```

**Option B** (only if Retell cannot combine a fixed query string with model parameters): add `dialledNumber` to the schema as a single-value enum so the model cannot change it:

```json
"dialledNumber": { "type": "string", "enum": ["[[AGENT_NUMBER]]"], "description": "Always this exact value." }
```

Even then a wrong number can do no harm: the server pins it to the key's shop and answers `404`.

**VERIFY IN DASHBOARD:** (a) for a `GET`, model parameters are sent as query-string parameters; (b) a `+` in a schema value or URL is percent-encoded as `%2B`; (c) the model knows the current date and time (a Retell dynamic variable for "now" — name **VERIFY**), because without it the model cannot build a valid range; the prompt uses `{{current_time}}` as a placeholder for whatever that variable is really called; (d) `integer` parameters arrive as digits (`60`).

---

## 3. `create_service_request` — `POST /retell/requests`

Purpose: record **one service request per call**. It books nothing.

**URL:** `POST https://api.quantixlabs.live/api/v1/agent/retell/requests`

**What Aera expects — the Retell envelope**

```json
{
  "name": "create_service_request",
  "args": {
    "caller": { "firstName": "Maria", "lastName": "Lopez" },
    "address": {
      "line1": "12 Elm Street",
      "line2": "Apt 3",
      "city": "Austin",
      "region": "TX",
      "postalCode": "78701",
      "countryCode": "US"
    },
    "issue": {
      "summary": "AC not cooling",
      "description": "Unit runs but blows warm air since yesterday.",
      "category": "Cooling"
    },
    "preferredWindow": {
      "startsAt": "2026-12-21T15:00:00.000Z",
      "endsAt": "2026-12-21T17:00:00.000Z"
    },
    "unit": { "type": "Central AC", "make": "Carrier", "model": "24ACC636" },
    "triage": "URGENT"
  },
  "call": {
    "call_id": "…",
    "from_number": "+15557654321",
    "to_number": "+15551234567"
  }
}
```

**Who supplies what — this is the rule that matters**

| Value | Comes from | Never from |
|---|---|---|
| Call id (idempotency key) | `call.call_id` — the **platform's call object** | the model |
| Dialled number (decides which shop) | `call.to_number` — platform's call object | the model |
| Caller's phone number | `call.from_number` — platform's call object | the model, or the caller speaking it |
| Everything else (name, address, issue, window, unit) | `args`, filled by the model from the conversation | — |

The model-facing parameter schema therefore contains **no** `callId`, `dialledNumber`, `phone`, `priority`, `price` or `budget`. If a model sends any of those inside `args`, Aera answers `422` naming the key and writes nothing (every `args` object is strict). Nothing is "silently ignored".

**`triage` (Phase 3.3) is the one urgency field, and it is not a priority.** It is a closed enum: exactly `SAFETY`, `URGENT` or `NORMAL`, upper case. The **server** maps it: `SAFETY` and `URGENT` both become request priority `URGENT`, `NORMAL` stays `NORMAL`; the level itself is recorded on the request's creation event and on the audit row, and staff are notified (the existing new-request notification, labelled `SAFETY CALL` or `URGENT`). The model can never choose a priority value, a price or a budget.

Everything else in `call` and in the envelope (transcript, metadata, timestamps, new fields Retell adds) is tolerated and ignored, and never logged. `null` values inside `args` are dropped before validation; empty strings in optional text fields count as "not given".

**Retell setting that must be OFF: "payload: args only".** If Retell is told to send only the model's arguments, the `call` object is missing and every request fails (`422`, "call.to_number is required"). The function must send the **full** `{name, args, call}` envelope. **VERIFY IN DASHBOARD** that the option exists, what it is called, and that the default is what the runbook assumes.

**Headers:** `Authorization: Bearer [[AGENT_KEY]]` and `Content-Type: application/json`.

**`args` rules (strict — unknown keys are a 422)**

| Field | Required | Rule |
|---|---|---|
| `caller.firstName` | yes | 1–80 chars after trimming |
| `caller.lastName` | yes | 1–80 chars after trimming |
| `caller.email` | no | valid email, ≤200. Accepted by Aera, **not collected** by the script (keeps the call short); leave it out of the Retell schema. |
| `address.line1` | yes | 1–200 |
| `address.city` | yes | 1–100 |
| `address.countryCode` | yes | exactly 2 letters (`US`); stored upper-case |
| `address.line2` | no | ≤200 |
| `address.region` | no | ≤100 (state/province) |
| `address.postalCode` | no | ≤20 |
| `issue.summary` | yes | 1–160 — a short title |
| `issue.description` | yes | 1–4000 |
| `issue.category` | yes | 1–120, free text (no fixed list in code) |
| `preferredWindow` | no | `{startsAt, endsAt}`, ISO-8601 **with offset**, `endsAt` after `startsAt`, span ≤ 14 days. **Aera does not check that it is one of the windows `check_availability` returned**; it is only stored as a preference on the request. Offering only real windows is enforced by the prompt, not by the server. |
| `triage` | no for the server (omitted means `NORMAL`); **required in the Retell schema below** so the model always states it | exactly `SAFETY`, `URGENT` or `NORMAL`. Any other value (lower case, `HIGH`, `EMERGENCY`, empty, not a string) is `422 VALIDATION_FAILED` naming `triage`, and nothing is written. `null` inside `args` is dropped like any null, so it means `NORMAL`. A retry of the same call id that **changes** the level is `AGENT_CALL_ID_REUSED`. |
| `unit.type`, `unit.make`, `unit.model` | no | each ≤120. If **all three** are given, Aera records a real Equipment record at the customer's address (reusing an identical one); with fewer, the text goes into the request's free-text equipment note only. |

**Success**

- First time for this call: **`201`**
- The same call id again with the **same** content: **`200`** with `replayed: true` — the original answer, nothing created twice.

```json
{ "data": { "requestId": "uuid", "requestNumber": 17, "customer": "NEW", "unitRecorded": false, "replayed": false } }
```

- `requestNumber` is the number the agent may speak (only on `201`, or `200` with `replayed: true`).
- `customer` is `NEW` or `EXISTING` (matched on same last name + same phone number). The agent says nothing about it.
- `unitRecorded` is `true` only when a full type+make+model produced an Equipment record. The agent says nothing about it.
- The response contains **no** caller details, by design, and does not echo `triage`.

**Failures (what each code means for the call — spoken lines are in `spoken-failures.md`)**

| HTTP | `error.code` | Meaning |
|---|---|---|
| 401 | `AGENT_AUTH_INVALID` | Key missing, malformed, unknown or revoked (all identical) |
| 403 | `COMPANY_CANCELLED` | Shop is cancelled; nothing is created |
| 404 | `RESOURCE_NOT_FOUND` | `call.to_number` is not this key's shop number (or the shop has no agent number) |
| 422 | `VALIDATION_FAILED` | Message lists each problem as `path: reason`, e.g. `address.city: …`. Also: `call.to_number is required` (no `call`, or a web test call with no phone numbers) |
| 422 | `AGENT_CALLER_NUMBER_UNAVAILABLE` | `call.from_number` missing, withheld, "unknown" or not E.164; **no request is created** |
| 422 | `AGENT_CALL_ID_REUSED` | This call id already created a request with **different** content |
| 429 | `RATE_LIMITED` | Too many calls in a minute (per key / per IP) |
| 429 | `AGENT_DAILY_LIMIT` | 100 requests in 24 h reached for the shop |
| 500 | `INTERNAL_SERVER_ERROR` | Unexpected server fault. Also what a malformed (non-JSON) body produces, by reading the error handler (not covered by a test) |

**Order in which Aera checks things** (explains which 4xx you see first): per-IP limit → key → cancelled-shop gate → per-key write limit → `call.to_number` pin → body shape → caller number → create.

**Retell parameter schema (what the model fills; this becomes `args`)**

```json
{
  "type": "object",
  "properties": {
    "caller": {
      "type": "object",
      "properties": {
        "firstName": { "type": "string", "description": "Caller's first name, as they said it." },
        "lastName":  { "type": "string", "description": "Caller's last name, as they said it." }
      },
      "required": ["firstName", "lastName"]
    },
    "address": {
      "type": "object",
      "properties": {
        "line1":       { "type": "string", "description": "Street number and street name of the property to be visited." },
        "line2":       { "type": "string", "description": "Apartment/unit. Omit if none." },
        "city":        { "type": "string" },
        "region":      { "type": "string", "description": "State or province. Omit if not given." },
        "postalCode":  { "type": "string", "description": "ZIP/postal code. Omit if not given." },
        "countryCode": { "type": "string", "description": "2-letter country code. Use [[COUNTRY_CODE]] unless the caller says otherwise." }
      },
      "required": ["line1", "city", "countryCode"]
    },
    "issue": {
      "type": "object",
      "properties": {
        "summary":     { "type": "string", "description": "Short title of the problem, under 160 characters." },
        "description": { "type": "string", "description": "What the caller described, in plain words. Do not add guesses or advice." },
        "category":    { "type": "string", "description": "Short label such as Cooling, Heating, Maintenance, Other." }
      },
      "required": ["summary", "description", "category"]
    },
    "triage": {
      "type": "string",
      "enum": ["SAFETY", "URGENT", "NORMAL"],
      "description": "SAFETY if you said a safety line during this call; URGENT if the caller answered yes to the urgent-situations question and you said no safety line; otherwise NORMAL. If unsure, the higher level. This is not a priority and not a promise."
    },
    "preferredWindow": {
      "type": "object",
      "description": "Only if the caller chose one of the windows returned by check_availability. Copy it exactly. Otherwise omit.",
      "properties": {
        "startsAt": { "type": "string" },
        "endsAt":   { "type": "string" }
      },
      "required": ["startsAt", "endsAt"]
    },
    "unit": {
      "type": "object",
      "description": "Only what the caller actually said about their equipment. Omit anything not said.",
      "properties": {
        "type":  { "type": "string", "description": "e.g. central AC, furnace, heat pump" },
        "make":  { "type": "string" },
        "model": { "type": "string" }
      }
    }
  },
  "required": ["caller", "address", "issue", "triage"]
}
```

(`[[COUNTRY_CODE]]` is the shop's country, e.g. `US`; `category` suggestions are only wording hints, any text up to 120 characters is accepted.)

**Retell configuration (VERIFY IN DASHBOARD)**

| Setting | Value |
|---|---|
| Function name | `create_service_request` |
| Description for the model | "Send the caller's details to the shop as a service request with their preferred time. Call at most once per call, only after you have all required details, and only after the caller agrees." |
| Method / URL | `POST` / URL above |
| Payload | **full envelope** (NOT "args only") |
| Headers | `Authorization: Bearer [[AGENT_KEY]]`, `Content-Type: application/json` |
| Timeout | the server does one database transaction; a timeout of roughly 10 seconds is a sensible starting point (a suggestion, not a Retell or Aera requirement) |
| Speak during execution | a short filler is fine ("Let me pass that on."), but the agent must not say it has been saved until the result is a success |

**VERIFY IN DASHBOARD**, all of these, because the adapter depends on them (they are also in `runbook.md` §Checklist):

1. The envelope really is `{ name, args, call }` and `call` contains `call_id`, `from_number` and `to_number` for a phone call, with exactly those spellings.
2. `call.from_number` and `call.to_number` are already in E.164 (`+` then digits).
3. A non-2xx response (and its JSON body) is passed back to the model so it can speak the right line. If Retell only gives the model a generic "function failed", the script falls back to the "function failed, no body" line.
4. Whether Retell **retries** a function call on timeout or error. A retry with the same `call_id` and same content is safe (it replays); a retry after the model changed its mind about a detail returns `AGENT_CALL_ID_REUSED`.
5. For a **forwarded** call, `from_number` is the original caller's number (see runbook).
