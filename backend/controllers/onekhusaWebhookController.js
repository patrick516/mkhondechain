// ─────────────────────────────────────────────────────────────
// OneKhusa Webhook Controller
//
// Events:
//   pushpayment.success  → collection confirmed (save/repay)
//   pushpayment.failed   → collection failed → reverse optimistic ledger
//   pushpayment.reversed → operator reversed a settled collection
//   payout.* / disbursement webhooks → loan payout outcome
//
// Signature: HMAC-SHA512(rawBody, event-specific secret) vs
// header X-OneKhusa-Webhook-Signature (timing-safe compare).
// Set ONEKHUSA_WEBHOOK_VERIFY=false only for local sandbox testing.
// ─────────────────────────────────────────────────────────────

const crypto = require("crypto");
const prisma = require("../utils/prismaClient");
const logger = require("../utils/logger");

function getSecretForEvent(eventName) {
  const map = {
    "pushpayment.success": process.env.ONEKHUSA_WEBHOOK_SECRET_SUCCESS,
    "pushpayment.failed": process.env.ONEKHUSA_WEBHOOK_SECRET_FAILED,
    "pushpayment.reversed": process.env.ONEKHUSA_WEBHOOK_SECRET_REVERSED,
    "payrequest.success": process.env.ONEKHUSA_WEBHOOK_SECRET_SUCCESS,
    "payout.success": process.env.ONEKHUSA_WEBHOOK_SECRET_PAYOUT,
    "payout.failed": process.env.ONEKHUSA_WEBHOOK_SECRET_PAYOUT,
  };
  return (
    map[eventName] ||
    process.env.ONEKHUSA_WEBHOOK_SECRET ||
    process.env.ONEKHUSA_WEBHOOK_SECRET_SUCCESS ||
    ""
  );
}

function verifySignature(rawBody, eventName, headerSignature) {
  if ((process.env.ONEKHUSA_WEBHOOK_VERIFY || "true").toLowerCase() === "false") {
    logger.warn("ONEKHUSA_WEBHOOK_VERIFY_DISABLED", { eventName });
    return true;
  }
  const secret = getSecretForEvent(eventName);
  if (!secret || !headerSignature) return false;

  const computed = crypto
    .createHmac("sha512", secret)
    .update(rawBody)
    .digest("hex");

  const a = Buffer.from(computed, "utf8");
  const b = Buffer.from(String(headerSignature).toLowerCase(), "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Reverse an optimistic save/repay after pushpayment.failed / .reversed.
 * Uses the stored before/after balances on the original transaction.
 */
async function reverseCollection(txn, reason) {
  return prisma.$transaction(async (tx) => {
    const fresh = await tx.transaction.findUnique({
      where: { id: txn.id },
    });
    if (!fresh || fresh.reversed || fresh.status === "failed") {
      return { alreadyReversed: true };
    }

    if (txn.type === "save") {
      await tx.member.update({
        where: { id: txn.memberId },
        data: {
          balance: { decrement: txn.amount },
          totalSaved: { decrement: txn.amount },
          savingsCount: { decrement: 1 },
        },
      });
      await tx.group.update({
        where: { id: txn.groupId },
        data: { fundBalance: { decrement: txn.amount } },
      });
    } else if (txn.type === "repay") {
      // Restore loan balance to what it was before this repayment.
      const member = await tx.member.findUnique({
        where: { id: txn.memberId },
      });
      const delta = txn.beforeLoanBalance - txn.afterLoanBalance;
      await tx.member.update({
        where: { id: txn.memberId },
        data: {
          loanBalance: { increment: delta },
          totalRepaid: { decrement: txn.amount },
          ...(member && member.loanBalance <= 0
            ? {}
            : {}),
        },
      });
      // Net that went to group fund = amount − platform fee (fee is
      // recorded as its own fee txn against this repayment's note).
      const feeTxn = await tx.transaction.findFirst({
        where: {
          memberId: txn.memberId,
          type: "fee",
          status: "success",
          note: { contains: txn.reference },
        },
      });
      const net = txn.amount - (feeTxn ? feeTxn.amount : 0);
      await tx.group.update({
        where: { id: txn.groupId },
        data: { fundBalance: { decrement: net } },
      });
      if (feeTxn) {
        await tx.transaction.update({
          where: { id: feeTxn.id },
          data: { status: "reversed", reversed: true, note: `${feeTxn.note} | REVERSED: ${reason}` },
        });
        await tx.systemConfig.upsert({
          where: { id: "singleton" },
          update: { totalPlatformFeesCollected: { decrement: feeTxn.amount } },
          create: { id: "singleton", totalPlatformFeesCollected: 0 },
        });
      }
    }

    await tx.transaction.update({
      where: { id: txn.id },
      data: {
        status: "failed",
        reversed: true,
        note: `${txn.note} | REVERSED: ${reason}`.slice(0, 500),
      },
    });

    await tx.transaction.create({
      data: {
        reference: `REV-${txn.reference}`.slice(0, 50),
        memberId: txn.memberId,
        groupId: txn.groupId,
        type: "reversal",
        amount: txn.amount,
        beforeBalance: 0,
        afterBalance: 0,
        status: "success",
        method: "System",
        reversalOfId: txn.id,
        note: `Reversal of ${txn.reference}: ${reason}`.slice(0, 500),
      },
    });

    return { reversed: true };
  });
}

/** Loan payout failed after we already marked the loan success. */
async function reverseLoanDisbursement(txn, reason) {
  return prisma.$transaction(async (tx) => {
    const fresh = await tx.transaction.findUnique({ where: { id: txn.id } });
    if (!fresh || fresh.reversed || fresh.status === "failed") {
      return { alreadyReversed: true };
    }

    await tx.group.update({
      where: { id: txn.groupId },
      data: { fundBalance: { increment: txn.amount } },
    });
    await tx.member.update({
      where: { id: txn.memberId },
      data: { loanBalance: { decrement: txn.amount } },
    });
    await tx.transaction.update({
      where: { id: txn.id },
      data: {
        status: "failed",
        reversed: true,
        note: `Payout reversed: ${reason}`.slice(0, 500),
      },
    });

    return { reversed: true };
  });
}

// POST /api/payments/onekhusa/webhook
exports.handleOneKhusaWebhook = async (req, res) => {
  const eventName = req.headers["x-onekhusa-webhook-event"] || "";
  const signature = req.headers["x-onekhusa-webhook-signature"] || "";
  const merchantHeader = req.headers["x-onekhusa-merchant-account-number"];

  const rawBody =
    req.rawBody ||
    (Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body || {})));

  if (!eventName) {
    return res.status(400).json({ error: "Missing X-OneKhusa-Webhook-Event" });
  }

  if (!verifySignature(rawBody.toString("utf8"), eventName, signature)) {
    logger.security.unauthorizedAccess(req.ip, req.path, eventName);
    return res.status(401).json({ error: "Invalid webhook signature" });
  }

  let payload;
  try {
    payload = JSON.parse(rawBody.toString("utf8"));
  } catch {
    return res.status(400).json({ error: "Invalid JSON payload" });
  }

  const sourceRef =
    payload.sourceReferenceNumber ||
    payload.merchantReferenceNumber ||
    payload.transactionReferenceNumber;

  logger.info("ONEKHUSA_WEBHOOK_RECEIVED", {
    eventName,
    sourceRef,
    merchantHeader,
    responseCode: payload.responseCode,
  });

  try {
    // ── Collection outcomes (save / repay) ──────────────────
    if (eventName.startsWith("pushpayment.")) {
      if (!sourceRef) {
        return res.status(200).json({ received: true });
      }

      // Our gateway returns sourceReferenceNumber as tx.reference
      // (alnum, ≤25 chars). Match exact, then prefix-tolerant.
      let txn = await prisma.transaction.findUnique({ where: { reference: sourceRef } });
      if (!txn) {
        txn = await prisma.transaction.findFirst({
          where: {
            OR: [
              { mobileMoneyRef: sourceRef },
              { reference: { startsWith: sourceRef.slice(0, 20) } },
            ],
            type: { in: ["save", "repay"] },
          },
          orderBy: { createdAt: "desc" },
        });
      }

      if (!txn) {
        logger.error("ONEKHUSA_WEBHOOK_UNKNOWN_REF", { eventName, sourceRef });
        return res.status(200).json({ received: true });
      }

      if (eventName === "pushpayment.success") {
        if (txn.status === "success" && !txn.reversed) {
          // Optimistic write already happened — just attach provider ref.
          if (!txn.mobileMoneyRef) {
            await prisma.transaction.update({
              where: { id: txn.id },
              data: {
                mobileMoneyRef:
                  payload.transactionReferenceNumber || sourceRef,
              },
            });
          }
          return res.status(200).json({ received: true, status: "success" });
        }
        if (txn.status === "pending") {
          await prisma.transaction.update({
            where: { id: txn.id },
            data: {
              status: "success",
              mobileMoneyRef:
                payload.transactionReferenceNumber || sourceRef,
            },
          });
          return res.status(200).json({ received: true, status: "success" });
        }
        return res.status(200).json({ received: true, status: txn.status });
      }

      // failed / reversed → undo optimistic ledger write
      const reason =
        eventName === "pushpayment.reversed"
          ? "operator_reversal"
          : (payload.errorMessages || ["push_failed"]).join(", ");

      const result = await reverseCollection(txn, reason);
      logger.warn("ONEKHUSA_COLLECTION_REVERSED", {
        reference: txn.reference,
        eventName,
        reason,
        ...result,
      });

      // Best-effort SMS to member
      try {
        const sendSms = require("../utils/africasTalkingSms");
        const member = await prisma.member.findUnique({
          where: { id: txn.memberId },
        });
        if (member) {
          await sendSms(
            member.phone,
            `MkhondeChain: Malipso sanathe. Payment MK${txn.amount} (${txn.reference}) was NOT completed — balances restored.\nPayment failed. No money was collected.`,
          );
        }
      } catch (smsErr) {
        logger.error("SMS_SEND_FAILED", { error: smsErr.message });
      }

      return res.status(200).json({ received: true, status: "reversed" });
    }

    // ── Loan payout outcomes ────────────────────────────────
    // Single-disbursement webhooks carry transactionCode MBA/MMW
    // and sourceReferenceNumber = our payout reference.
    if (
      eventName.includes("payout") ||
      eventName.includes("disbursement") ||
      payload.transactionCode === "MMW" ||
      payload.transactionCode === "MBA"
    ) {
      if (!sourceRef) return res.status(200).json({ received: true });

      const failed =
        eventName.includes("failed") ||
        eventName.includes("revers") ||
        payload.transactionStatusCode === "F" ||
        payload.transactionStatusCode === "R" ||
        (payload.responseCode || "").startsWith("E");

      const success =
        eventName.includes("success") ||
        payload.transactionStatusCode === "S" ||
        payload.responseCode === "S100";

      let txn = await prisma.transaction.findUnique({
        where: { reference: sourceRef },
      });
      if (!txn) {
        txn = await prisma.transaction.findFirst({
          where: {
            type: "borrow",
            OR: [
              { mobileMoneyRef: sourceRef },
              { reference: { startsWith: sourceRef.slice(0, 20) } },
            ],
          },
          orderBy: { createdAt: "desc" },
        });
      }

      if (!txn) {
        logger.error("ONEKHUSA_PAYOUT_WEBHOOK_UNKNOWN_REF", {
          eventName,
          sourceRef,
        });
        return res.status(200).json({ received: true });
      }

      if (failed) {
        const result = await reverseLoanDisbursement(
          txn,
          eventName || "payout_failed",
        );
        logger.warn("ONEKHUSA_PAYOUT_REVERSED", {
          reference: txn.reference,
          eventName,
          ...result,
        });
      } else if (success && txn.status === "success" && !txn.mobileMoneyRef) {
        await prisma.transaction.update({
          where: { id: txn.id },
          data: {
            mobileMoneyRef: payload.transactionReferenceNumber || sourceRef,
          },
        });
      }

      return res.status(200).json({ received: true });
    }

    // Unknown event — acknowledge so OneKhusa stops retrying
    return res.status(200).json({ received: true, ignored: eventName });
  } catch (err) {
    logger.error("ONEKHUSA_WEBHOOK_PROCESSING_ERROR", {
      eventName,
      sourceRef,
      error: err.message,
      stack: err.stack,
    });
    // 200: avoid infinite provider retries; error is logged for review.
    return res.status(200).json({ received: true, error: "processing_error" });
  }
};
