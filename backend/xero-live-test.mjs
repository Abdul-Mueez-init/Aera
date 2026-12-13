// Aera -> Xero live proof (task 1.11c): customer + invoice + payment, sync twice.
// Prereqs: 1.11b applied; backend running locally on TEST database, PORT=3000;
// XERO_CLIENT_ID / XERO_CLIENT_SECRET / XERO_REDIRECT_URI set in backend/.env
// (redirect URI http://localhost:3000/api/v1/accounting/xero/callback).
// Currency defaults to NZD because Xero's Demo Company base currency is NZD and
// the payment needs a bank account in the payment currency. Using your own org
// instead? Run: set XERO_PROOF_CURRENCY=USD  (its base currency), then node ...
// Run: node xero-live-test.mjs
import readline from "node:readline";

const BASE = "http://localhost:3000/api/v1";
const suffix = `${Date.now()}`;
const CURRENCY = (process.env.XERO_PROOF_CURRENCY || "NZD").toUpperCase();

async function call(method, path, token, body, extraHeaders = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...extraHeaders,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error(`\nFAILED ${method} ${path} -> ${res.status}`);
    console.error(JSON.stringify(json, null, 2));
    process.exit(1);
  }
  return json.data;
}

const reg = await call("POST", "/auth/register", null, {
  email: `xero-owner-${suffix}@example.com`,
  password: "correct-horse-battery-staple",
  firstName: "Xero",
  lastName: "Tester",
  companyName: `Xero Invoice Co ${suffix}`,
});
const token = reg.accessToken;
console.log("1. Registered owner + company");

const customer = await call("POST", "/customers", token, {
  firstName: "Ahmed",
  lastName: `Raza ${suffix.slice(-6)}`,
  email: `ahmed.raza.${suffix}@example.com`,
});
const address = await call("POST", `/customers/${customer.id}/addresses`, token, {
  label: "Home",
  line1: "100 Skyline Blvd",
  city: "Houston",
  countryCode: "US",
});
console.log("2. Customer + address created");

const job = await call("POST", "/jobs", token, {
  customerId: customer.id,
  serviceAddressId: address.id,
  serviceType: "AC Repair",
  problemDescription: "Unit not cooling",
});
console.log("3. Job created:", job.id);

const techEmail = `xero-tech-${suffix}@example.com`;
const invite = await call("POST", "/companies/current/invitations", token, {
  email: techEmail,
  firstName: "Tech",
  lastName: "User",
  role: "TECHNICIAN",
});
const techAccept = await call("POST", "/auth/accept-invitation", null, {
  token: invite.invitationToken,
  email: techEmail,
  password: "correct-horse-battery-staple",
});
const techToken = techAccept.accessToken;
console.log("4. Technician invited + accepted");

await call("POST", `/jobs/${job.id}/assign`, token, {
  technicianId: techAccept.user.id,
});
const start = new Date(Date.now() + 172800 * 1000);
const end = new Date(Date.now() + 176400 * 1000);
await call("POST", `/schedule/jobs/${job.id}/schedule`, token, {
  scheduledStart: start.toISOString(),
  scheduledEnd: end.toISOString(),
});
console.log("5. Job assigned + scheduled");

await call("POST", `/jobs/${job.id}/status`, techToken, { status: "EN_ROUTE" });
await call("POST", `/jobs/${job.id}/start/override`, token, {
  reason: "Live proof start override",
});
console.log("6. Job started");

await call("POST", `/jobs/${job.id}/parts`, techToken, {
  name: "Defrost Control Board",
  quantity: 1,
  unitPriceMinor: 14500,
  currency: CURRENCY,
});
await call("POST", `/jobs/${job.id}/parts`, techToken, {
  name: "Refrigerant R-410A (lbs)",
  quantity: 2,
  unitPriceMinor: 6500,
  currency: CURRENCY,
});
await call("POST", `/jobs/${job.id}/complete`, techToken, {
  summary: "Replaced defrost board, topped up refrigerant. Cooling normally.",
});
console.log(`7. Parts added (275 ${CURRENCY} total), job completed`);

const invoice = await call("POST", `/invoices/from-job/${job.id}`, token, {});
await call("POST", `/invoices/${invoice.id}/issue`, token, {});
console.log(
  "8. Invoice issued:",
  invoice.invoiceNumber ?? invoice.id,
  "totalMinor:",
  invoice.totalMinor,
);

await call(
  "POST",
  `/invoices/${invoice.id}/payments`,
  token,
  { amountMinor: 27500, currency: CURRENCY, method: "CARD", reference: "ch_live_proof" },
  { "Idempotency-Key": `payment-${suffix}` },
);
console.log(`9. Payment recorded (275 ${CURRENCY}, invoice PAID)`);

const { authorizeUrl } = await call("POST", "/accounting/xero/connect", token, {});
console.log("\n10. Open this URL, approve the DEMO COMPANY (tick only that one):\n");
console.log(authorizeUrl);

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
await new Promise((resolve) =>
  rl.question("\nPress Enter here AFTER approving... ", resolve),
);
rl.close();

const run1 = await call("POST", "/accounting/sync", token, {
  provider: "XERO",
});
console.log("\n11. First sync:", JSON.stringify(run1, null, 2));
if (run1.failedCount > 0) {
  const detail = await call("GET", `/accounting/sync-runs/${run1.id}`, token);
  console.log("\nFirst sync error rows:", JSON.stringify(detail.errors ?? detail, null, 2));
}

const run2 = await call("POST", "/accounting/sync", token, {
  provider: "XERO",
});
console.log("\n12. Second sync:", JSON.stringify(run2, null, 2));

if (run1.createdCount === 3 && run2.createdCount === 0) {
  console.log(
    "\nPROOF PASSED: customer + invoice + payment created in Xero, zero duplicates on re-sync.",
  );
  console.log(
    `In Xero Demo Company: Business -> Invoices, find Ahmed Raza ${suffix.slice(-6)}'s 275 ${CURRENCY} invoice, marked Paid.`,
  );
} else {
  console.log(
    "\nCheck counts: expected run1 created=3 (customer, invoice, payment), run2 created=0.",
  );
}
