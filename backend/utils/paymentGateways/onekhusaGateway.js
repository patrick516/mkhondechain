// ─────────────────────────────────────────────────────────────
// OneKhusa Payment Gateway
// Collections  → Direct Push Payment (USSD/PIN prompt on wallet)
// Disbursements → Single Disbursement (mobile money payout)
//
// Async model: initiate* only confirms the prompt/acceptance.
// Final money movement is confirmed (or reversed) via webhooks
// handled in controllers/onekhusaWebhookController.js.
// ─────────────────────────────────────────────────────────────

require("dotenv").config();
const logger = require("../logger");

const BASE_URLS = {
  sandbox: "https://api.onekhusa.com/sandbox/v1",
  live: "https://api.onekhusa.com/live/v1",
};

function getBaseUrl() {
  const env = (process.env.ONEKHUSA_ENV || "sandbox").toLowerCase();
  return env === "live" ? BASE_URLS.live : BASE_URLS.sandbox;
}

function requireEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`OneKhusa missing required env var: ${name}`);
  }
  return value;
}

function getMerchantAccountNumber() {
  const raw = requireEnv("ONEKHUSA_MERCHANT_ACCOUNT");
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 10000000 || n > 99999999) {
    throw new Error(
      "ONEKHUSA_MERCHANT_ACCOUNT must be an 8-digit merchant account number",
    );
  }
  return n;
}

/** Normalize Malawi phone variants → 0XXXXXXXXX (OneKhusa MSISDN format). */
function toMsisdn(phone) {
  if (!phone) throw new Error("Phone number is required");
  let p = String(phone).replace(/[\s\-()]/g, "");
  if (p.startsWith("+265")) p = "0" + p.slice(4);
  else if (p.startsWith("265")) p = "0" + p.slice(3);
  if (!/^0\d{9}$/.test(p)) {
    throw new Error(`Invalid Malawi phone number: ${phone}`);
  }
  return p;
}

/** Keep sourceReferenceNumber within OneKhusa's 5–25 char limit. */
function toSourceRef(reference) {
  const cleaned = String(reference).replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  if (cleaned.length < 5) {
    return (cleaned + Date.now()).slice(0, 25);
  }
  return cleaned.slice(0, 25);
}

// ── Access token (5-minute JWT) with cache ───────────────────
let cachedToken = null;
let cachedTokenExpiresAt = 0;

async function getAccessToken() {
  const now = Date.now();
  if (cachedToken && now < cachedTokenExpiresAt) {
    return cachedToken;
  }

  const body = {
    apiKey: requireEnv("ONEKHUSA_API_KEY"),
    apiSecret: requireEnv("ONEKHUSA_API_SECRET"),
    organisationId: requireEnv("ONEKHUSA_ORGANISATION_ID"),
    merchantAccountNumber: getMerchantAccountNumber(),
  };

  const res = await fetch(`${getBaseUrl()}/account/getAccessToken`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.accessToken) {
    logger.error("ONEKHUSA_TOKEN_FAILED", {
      status: res.status,
      body: data,
    });
    throw new Error(
      `OneKhusa token request failed: ${res.status} ${data.title || data.detail || ""}`,
    );
  }

  // Refresh 30s before actual expiry
  const ttlMs = (data.expiryInMinutes || 5) * 60 * 1000 - 30_000;
  cachedToken = data.accessToken;
  cachedTokenExpiresAt = now + Math.max(ttlMs, 30_000);

  logger.info("ONEKHUSA_TOKEN_OK", {
    expiresOn: data.expiresOn,
    env: process.env.ONEKHUSA_ENV || "sandbox",
  });
  return cachedToken;
}

async function apiFetch(path, { method = "POST", body, idempotencyKey } = {}) {
  const token = await getAccessToken();
  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    "Accept-Language": "en",
  };
  if (idempotencyKey) headers["X-Idempotency-Key"] = idempotencyKey;

  const res = await fetch(`${getBaseUrl()}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });

  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }

  return { ok: res.ok, status: res.status, data };
}

// ── Connectors (Airtel / TNM ids) with cache ─────────────────
let cachedConnectors = null;
let cachedConnectorsAt = 0;

async function getConnectors() {
  if (cachedConnectors && Date.now() - cachedConnectorsAt < 60 * 60 * 1000) {
    return cachedConnectors;
  }
  const { ok, status, data } = await apiFetch("/core/connectors/GetAll", {
    method: "GET",
  });
  if (!ok || !Array.isArray(data)) {
    logger.error("ONEKHUSA_CONNECTORS_FAILED", { status, data });
    throw new Error("Failed to load OneKhusa connectors");
  }
  cachedConnectors = data;
  cachedConnectorsAt = Date.now();
  return cachedConnectors;
}

function pickConnector(connectors, { msisdn, purpose }) {
  // Env overrides win (set after first portal lookup if names differ)
  const envId =
    purpose === "payout"
      ? process.env.ONEKHUSA_CONNECTOR_PAYOUT ||
        process.env.ONEKHUSA_CONNECTOR_AIRTEL
      : msisdn.startsWith("088")
        ? process.env.ONEKHUSA_CONNECTOR_TNM
        : process.env.ONEKHUSA_CONNECTOR_AIRTEL;

  if (envId) return Number(envId);

  const mno = connectors.filter((c) => c.channelCode === "M");
  if (purpose === "payout") {
    // Prefer an active MNO connector for disbursements
    const active = mno.find((c) => c.isActive) || mno[0];
    if (!active) throw new Error("No mobile-money connector available");
    return active.connectorId;
  }

  const wantTnm = msisdn.startsWith("088");
  const match = mno.find((c) => {
    const name = (c.connectorName || "").toLowerCase();
    return wantTnm
      ? name.includes("tnm") || name.includes("mpamba")
      : name.includes("airtel");
  });
  if (!match) {
    if (mno[0]) return mno[0].connectorId;
    throw new Error("No matching mobile-money connector for payer number");
  }
  return match.connectorId;
}

function getCapturedBy() {
  return (
    process.env.ONEKHUSA_CAPTURED_BY || "admin@mkhondechain.local"
  );
}

// ── Public gateway interface (required by paymentGateway.js) ─

/**
 * Pull money from member wallet → OneKhusa merchant balance (the vault).
 * Sends a USSD/PIN prompt to the member's phone.
 *
 * Returns after the prompt is dispatched (responseCode I100).
 * Final confirmation/failure arrives via pushpayment.* webhooks.
 */
async function initiateMobileCheckout(phoneNumber, amount, reference) {
  const msisdn = toMsisdn(phoneNumber);
  const sourceReferenceNumber = toSourceRef(reference);
  const numericAmount = Number(amount);
  if (!numericAmount || numericAmount < 1) {
    throw new Error("Invalid amount");
  }

  const connectors = await getConnectors();
  const connectorId = pickConnector(connectors, {
    msisdn,
    purpose: "collection",
  });

  const body = {
    merchantAccountNumber: getMerchantAccountNumber(),
    connectorId,
    payerAccountNumber: msisdn,
    sourceReferenceNumber,
    transactionDescription: `MkhondeChain ${reference}`,
    transactionAmount: numericAmount,
    capturedBy: getCapturedBy(),
  };

  const { ok, status, data } = await apiFetch(
    "/collections/push/direct/initiate",
    {
      body,
      idempotencyKey: sourceReferenceNumber,
    },
  );

  // I100 = prompt dispatched (NOT payment confirmation)
  if (!ok || data.responseCode !== "I100") {
    logger.error("ONEKHUSA_PUSH_INITIATE_FAILED", {
      reference,
      status,
      responseCode: data.responseCode,
      data,
    });
    throw new Error(
      data.detail ||
        data.title ||
        `OneKhusa push payment initiation failed (${data.responseCode || status})`,
    );
  }

  logger.info("ONEKHUSA_PUSH_INITIATED", {
    reference,
    sourceReferenceNumber,
    msisdn,
    amount: numericAmount,
    connectorId,
    responseCode: data.responseCode,
  });

  return {
    success: true,
    reference: sourceReferenceNumber,
    providerRef: data.transactionReferenceNumber || null,
    responseCode: data.responseCode,
    async: true,
    provider: "OneKhusa",
  };
}

/**
 * Push money from OneKhusa merchant balance → member wallet (loan payout).
 * Sandbox test wallet: 111100000112 (success), 111100000330 (suspended).
 */
async function sendMobileMoney(phoneNumber, amount, reference) {
  const msisdn = toMsisdn(phoneNumber);
  const sourceReferenceNumber = toSourceRef(reference);
  const numericAmount = Number(amount);
  if (!numericAmount || numericAmount < 1) {
    throw new Error("Invalid amount");
  }

  const connectors = await getConnectors();
  const connectorId = pickConnector(connectors, {
    msisdn,
    purpose: "payout",
  });

  const body = {
    merchantAccountNumber: getMerchantAccountNumber(),
    sourceReferenceNumber,
    beneficiaryName:
      process.env.ONEKHUSA_BENEFICIARY_NAME || "MkhondeChain Member",
    beneficiaryAccountNumber: msisdn,
    connectorId,
    transactionAmount: numericAmount,
    transactionDescription: `MkhondeChain payout ${reference}`,
    capturedBy: getCapturedBy(),
  };

  const { ok, status, data } = await apiFetch(
    "/disbursements/single/add",
    {
      body,
      idempotencyKey: sourceReferenceNumber,
    },
  );

  // S100 = payout accepted/created. Errors come back as E-codes.
  const code = data.responseCode || "";
  if (!ok || (code && code.startsWith("E"))) {
    logger.error("ONEKHUSA_PAYOUT_FAILED", {
      reference,
      status,
      responseCode: code,
      data,
    });
    throw new Error(
      data.detail ||
        data.title ||
        `OneKhusa payout failed (${code || status})`,
    );
  }

  logger.info("ONEKHUSA_PAYOUT_ACCEPTED", {
    reference,
    sourceReferenceNumber,
    msisdn,
    amount: numericAmount,
    connectorId,
    responseCode: code,
    transactionReferenceNumber: data.transactionReferenceNumber,
  });

  return {
    success: true,
    reference: data.transactionReferenceNumber || sourceReferenceNumber,
    sourceReferenceNumber,
    responseCode: code,
    async: true,
    provider: "OneKhusa",
  };
}

/** Optional helper for ops/scripts — current merchant balance. */
async function getMerchantBalance() {
  const { ok, status, data } = await apiFetch(
    "/merchants/balance",
    { method: "GET" },
  );
  if (!ok) {
    throw new Error(`Balance query failed: ${status}`);
  }
  return data;
}

module.exports = {
  initiateMobileCheckout,
  sendMobileMoney,
  getAccessToken,
  getConnectors,
  getMerchantBalance,
  toMsisdn,
  toSourceRef,
};
