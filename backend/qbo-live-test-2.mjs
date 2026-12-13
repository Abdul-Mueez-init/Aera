// Aera -> QuickBooks sandbox live proof 2 (invoice + payment).
// Prereq: backend running locally on TEST database, PORT=3000.
// Run: node qbo-live-test-2.mjs
import readline from "node:readline";

const BASE = "http://localhost:3000/api/v1";
const suffix = `${Date.now()}`;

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
  email: `qbo2-owner-${suffix}@example.com`,
  password: "correct-horse-battery-staple",
  firstName: "Qbo",
  lastName: "Tester",
  companyName: `QBO Invoice Co ${suffix}`,
});
const token = reg.accessToken;
console.log("1. Registered owner + company");

const customer = await call("POST", "/customers", token, {
  firstName: "Ahmed",
  lastName: "Raza",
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

const techEmail = `qbo2-tech-${suffix}@example.com`;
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
  currency: "USD",
});
await call("POST", `/jobs/${job.id}/parts`, techToken, {
  name: "Refrigerant R-410A (lbs)",
  quantity: 2,
  unitPriceMinor: 6500,
  currency: "USD",
});
await call("POST", `/jobs/${job.id}/complete`, techToken, {
  summary: "Replaced defrost board, topped up refrigerant. Cooling normally.",
});
console.log("7. Parts added ($275 total), job completed");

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
  { amountMinor: 27500, currency: "USD", method: "CARD", reference: "ch_live_proof" },
  { "Idempotency-Key": `payment-${suffix}` },
);
console.log("9. Payment recorded ($275, invoice PAID)");

const { authorizeUrl } = await call("POST", "/accounting/quickbooks/connect", token, {});
console.log("\n10. Open this URL, approve the SANDBOX company:\n");
console.log(authorizeUrl);

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
await new Promise((resolve) =>
  rl.question("\nPress Enter here AFTER approving... ", resolve),
);
rl.close();

const run1 = await call("POST", "/accounting/sync", token, {
  provider: "QUICKBOOKS_ONLINE",
});
console.log("\n11. First sync:", JSON.stringify(run1, null, 2));

const run2 = await call("POST", "/accounting/sync", token, {
  provider: "QUICKBOOKS_ONLINE",
});
console.log("\n12. Second sync:", JSON.stringify(run2, null, 2));

if (run1.createdCount === 3 && run2.createdCount === 0) {
  console.log(
    "\nPROOF 2 PASSED: customer + invoice + payment created in QuickBooks, zero duplicates on re-sync.",
  );
  console.log(
    "In QuickBooks sandbox: Sales -> Invoices, find Ahmed Raza's $275 invoice, marked Paid.",
  );
} else {
  console.log(
    "\nCheck counts: expected run1 created=3 (customer, invoice, payment), run2 created=0.",
  );
}
