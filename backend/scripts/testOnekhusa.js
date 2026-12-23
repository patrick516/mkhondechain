// ─────────────────────────────────────────────────────────────
// OneKhusa sandbox smoke test
// Run:  node scripts/testOnekhusa.js
// Requires: ONEKHUSA_* in backend/.env (merchant account filled)
// ─────────────────────────────────────────────────────────────

require("dotenv").config({ path: require("path").join(__dirname, "../.env") });

const gateway = require("../utils/paymentGateways/onekhusaGateway");

function fail(msg, err) {
  console.error(`\n✖ ${msg}`);
  if (err) console.error("  ", err.message || err);
  process.exitCode = 1;
}

function ok(msg) {
  console.log(`✔ ${msg}`);
}

async function main() {
  console.log("OneKhusa sandbox test");
  console.log("  env:   ", process.env.ONEKHUSA_ENV || "sandbox");
  console.log("  org:   ", process.env.ONEKHUSA_ORGANISATION_ID);
  console.log(
    "  merchant:",
    process.env.ONEKHUSA_MERCHANT_ACCOUNT || "(NOT SET — fill .env)",
  );

  if (!process.env.ONEKHUSA_MERCHANT_ACCOUNT) {
    fail(
      "Set ONEKHUSA_MERCHANT_ACCOUNT in backend/.env first (8-digit number from portal → Merchants)",
    );
    return;
  }

  // 1. Token
  try {
    const token = await gateway.getAccessToken();
    ok(`Access token obtained (${token.slice(0, 20)}...)`);
  } catch (err) {
    fail("Token request", err);
    return;
  }

  // 2. Connectors
  try {
    const connectors = await gateway.getConnectors();
    const mno = connectors.filter((c) => c.channelCode === "M");
    ok(`Connectors loaded: ${connectors.length} total, ${mno.length} mobile-money`);
    mno.forEach((c) =>
      console.log(
        `    - ${c.connectorName} (id=${c.connectorId}, active=${c.isActive})`,
      ),
    );
  } catch (err) {
    fail("Connectors", err);
    return;
  }

  // 3. Push payment (collection) — prompt only; confirm in portal
  const saveRef = `SAV${Date.now()}`.slice(0, 25);
  try {
    const result = await gateway.initiateMobileCheckout(
      "0991234567",
      100,
      saveRef,
    );
    ok(
      `Push payment initiated: ref=${result.reference} code=${result.responseCode}`,
    );
    console.log(
      "    → In portal: Test Your Integration → Simulate Push Payment",
    );
    console.log("    → Then watch ngrok for POST /api/payments/onekhusa/webhook");
  } catch (err) {
    fail("Push payment initiate", err);
  }

  // 4. Payout (loan disbursement) — sandbox test wallet
  const loanRef = `BOR${Date.now()}`.slice(0, 25);
  try {
    const result = await gateway.sendMobileMoney(
      "111100000112",
      1000,
      loanRef,
    );
    ok(
      `Payout accepted: ref=${result.reference} code=${result.responseCode}`,
    );
    console.log("    → Sandbox wallet 111100000112 should receive MK1000 (simulated)");
  } catch (err) {
    fail("Payout initiate", err);
  }

  console.log("\nDone. Check portal balances + webhook logs.");
}

main().catch((err) => fail("Unexpected error", err));
