// Aera -> QuickBooks sandbox live proof (customers).
// Prereq: backend running locally on the TEST database (pnpm start).
// Run: node qbo-live-test.mjs
import readline from "node:readline";

const BASE = "http://localhost:3000/api/v1";
const suffix = `${Date.now()}`;

async function call(method, path, token, body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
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
  email: `qbo-owner-${suffix}@example.com`,
  password: "correct-horse-battery-staple",
  firstName: "Qbo",
  lastName: "Tester",
  companyName: `QBO Test Co ${suffix}`,
});
const token = reg.accessToken;
console.log("1. Registered owner + company:", reg.company.id);

const customer = await call("POST", "/customers", token, {
  firstName: "Sarah",
  lastName: "Khan",
  email: `sarah.khan.${suffix}@example.com`,
});
console.log("2. Created customer:", customer.id);

const { authorizeUrl } = await call(
  "POST",
  "/accounting/quickbooks/connect",
  token,
  {},
);
console.log("\n3. Open this URL in your browser, log into Intuit,");
console.log("   pick the SANDBOX company, and approve:\n");
console.log(authorizeUrl);
console.log(
  "\n   You should land on a page saying QuickBooks is connected.",
);

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
await new Promise((resolve) =>
  rl.question("\nPress Enter here AFTER approving... ", resolve),
);
rl.close();

const run1 = await call("POST", "/accounting/sync", token, {
  provider: "QUICKBOOKS_ONLINE",
});
console.log("\n4. First sync:", JSON.stringify(run1, null, 2));

const run2 = await call("POST", "/accounting/sync", token, {
  provider: "QUICKBOOKS_ONLINE",
});
console.log("\n5. Second sync:", JSON.stringify(run2, null, 2));

if (run1.createdCount >= 1 && run2.createdCount === 0) {
  console.log(
    "\nPROOF PASSED: customer created in QuickBooks once, zero duplicates on re-sync.",
  );
  console.log(
    "Now open the sandbox company in QuickBooks and find Sarah Khan under Customers.",
  );
} else {
  console.log("\nCheck the counts above: expected run1 created>=1, run2 created=0.");
}
