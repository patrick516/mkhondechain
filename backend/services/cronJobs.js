// Scheduled jobs:
//   1. Nightly vault reconciliation — compares the ledger's
//      total savings against a manually-entered known balance,
//      and alerts every superadmin by SMS if they don't match.
//   2. Daily overdue-loan check — reminds any member whose loan
//      has passed its due date and is still outstanding. Sends
//      exactly one reminder per loan (see overdueReminderSent).
//   3. Loan-approval watchdog — every 15 min, SMS + in-app alert
//      the group leader when a loan request has sat pending >1h.
//   4. Daily leader digest — grouped SMS (saves / repays / loans /
//      disputes) at each group's customizable digestHour.
// ─────────────────────────────────────────────────────────────

const cron = require("node-cron");
const prisma = require("../utils/prismaClient");
const sendSms = require("../utils/africasTalkingSms");
const alertSuperadmins = require("../utils/alertSuperadmins");
const alertLeader = require("../utils/alertLeader");
const notifyGroup = require("../utils/notifyGroup");
const logger = require("../utils/logger");

async function runVaultReconciliation() {
  try {
    const memberSums = await prisma.member.aggregate({
      _sum: { balance: true },
    });
    const ledgerTotal = memberSums._sum.balance || 0;

    const config = await prisma.systemConfig.findUnique({
      where: { id: "singleton" },
    });
    const knownBalance = config?.knownMobileMoneyBalance ?? 0;

    const difference = Math.round((ledgerTotal - knownBalance) * 100) / 100;

    logger.info("VAULT_RECONCILIATION_CHECK", {
      ledgerTotal,
      knownBalance,
      difference,
    });

    if (difference !== 0) {
      await alertSuperadmins(
        "Vault mismatch detected",
        `Ledger total: MK${ledgerTotal.toLocaleString()}\n` +
          `Known balance: MK${knownBalance.toLocaleString()}\n` +
          `Difference: MK${difference.toLocaleString()}\n` +
          `Check immediately.`,
      );
      logger.error("VAULT_RECONCILIATION_MISMATCH", {
        ledgerTotal,
        knownBalance,
        difference,
      });
    }
  } catch (err) {
    logger.error("VAULT_RECONCILIATION_JOB_ERROR", { error: err.message });
  }
}

async function checkOverdueLoans() {
  try {
    const now = new Date();
    const overdueLoans = await prisma.transaction.findMany({
      where: {
        type: "borrow",
        status: "success",
        dueDate: { lt: now },
        overdueReminderSent: false,
      },
      include: { member: true },
    });

    for (const loan of overdueLoans) {
      if (!loan.member || loan.member.loanBalance <= 0) continue;

      try {
        await sendSms(
          loan.member.phone,
          `MkhondeChain: Ngongole yanu MK${loan.amount.toLocaleString()} yapitilira tsiku lobweza.\n` +
            `Your loan of MK${loan.amount.toLocaleString()} is now overdue. Please repay as soon as possible.`,
        );
      } catch (smsErr) {
        logger.error("OVERDUE_REMINDER_SMS_FAILED", {
          memberId: loan.memberId,
          error: smsErr.message,
        });
      }

      await prisma.transaction.update({
        where: { id: loan.id },
        data: { overdueReminderSent: true },
      });

      logger.info("OVERDUE_LOAN_REMINDER_SENT", {
        memberId: loan.memberId,
        groupId: loan.groupId,
        reference: loan.reference,
        dueDate: loan.dueDate,
      });
    }
  } catch (err) {
    logger.error("OVERDUE_LOAN_CHECK_ERROR", { error: err.message });
  }
}

// ── Loan approval watchdog (every 15 minutes) ────────────────
// One SMS + one in-app notification per stuck request, to the
// group leader (and all group admins see the in-app badge).
async function checkStuckLoanApprovals() {
  try {
    const cutoff = new Date(Date.now() - 60 * 60 * 1000); // 1 hour ago
    const stuck = await prisma.transaction.findMany({
      where: {
        type: "borrow",
        status: "pending",
        approvalReminderSent: false,
        createdAt: { lt: cutoff },
      },
      include: { member: true, group: true },
    });

    for (const loan of stuck) {
      const name = loan.member
        ? `${loan.member.firstName || ""} ${loan.member.surname || ""}`.trim() ||
          loan.member.phone
        : "Member";

      // SMS the leader (once)
      await alertLeader(
        loan.groupId,
        "NGONGOLE / Loan waiting",
        `${name} yasindikiza MK${loan.amount.toLocaleString()}.\n` +
          `Loan request waiting 1+ hour — approve or reject on dashboard.\n` +
          `Ref: ${loan.reference}`,
      );

      // In-app for every admin in the group
      await notifyGroup({
        groupId: loan.groupId,
        type: "loan_approval_overdue",
        title: "Loan approval overdue (1h+)",
        body: `${name} — MK${loan.amount.toLocaleString()} waiting for your decision`,
        reference: loan.reference,
      });

      await prisma.transaction.update({
        where: { id: loan.id },
        data: { approvalReminderSent: true },
      });

      logger.info("LOAN_APPROVAL_REMINDER_SENT", {
        groupId: loan.groupId,
        reference: loan.reference,
        amount: loan.amount,
        waitingSince: loan.createdAt,
      });
    }
  } catch (err) {
    logger.error("STUCK_LOAN_CHECK_ERROR", { error: err.message });
  }
}

// ── Daily leader digest (customizable hour per group) ────────
// Runs every minute; fires once per group per day when local
// hour === settings.digestHour. Grouped, time-sorted SMS.
async function sendDailyDigests() {
  try {
    const now = new Date();
    const hour = now.getHours();
    const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());

    const settings = await prisma.systemSetting.findMany({
      where: { digestHour: hour },
      include: {
        group: {
          include: { leader: true },
        },
      },
    });

    for (const s of settings) {
      // Already sent today?
      if (s.lastDigestAt && s.lastDigestAt >= startOfDay) continue;
      if (s.group.status !== "active") continue;

      const groupId = s.groupId;

      const [saves, repays, loans, disputes] = await Promise.all([
        prisma.transaction.findMany({
          where: { groupId, type: "save", status: "success", createdAt: { gte: startOfDay } },
          include: { member: true },
          orderBy: { createdAt: "asc" },
        }),
        prisma.transaction.findMany({
          where: { groupId, type: "repay", status: "success", createdAt: { gte: startOfDay } },
          include: { member: true },
          orderBy: { createdAt: "asc" },
        }),
        prisma.transaction.findMany({
          where: { groupId, type: "borrow", status: "success", createdAt: { gte: startOfDay } },
          include: { member: true },
          orderBy: { createdAt: "asc" },
        }),
        prisma.dispute.findMany({
          where: { groupId, createdAt: { gte: startOfDay } },
          include: { member: true },
          orderBy: { createdAt: "asc" },
        }),
      ]);

      if (!saves.length && !repays.length && !loans.length && !disputes.length) {
        // Quiet day — mark as handled so we don't re-query all day
        await prisma.systemSetting.update({
          where: { id: s.id },
          data: { lastDigestAt: now },
        });
        continue;
      }

      const fmtName = (m) =>
        m ? `${m.firstName || ""} ${m.surname || ""}`.trim() || m.phone : "?";
      const fmtTime = (d) =>
        `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;

      const lines = [];
      const dateLabel = now.toLocaleDateString("en-GB", {
        day: "2-digit",
        month: "short",
      });

      if (saves.length) {
        const items = saves
          .map((t) => `${fmtTime(t.createdAt)} ${fmtName(t.member)} MK${t.amount}`)
          .join(" | ");
        lines.push(`SAVED (${saves.length}): ${items}`);
      }
      if (repays.length) {
        const items = repays
          .map((t) => `${fmtTime(t.createdAt)} ${fmtName(t.member)} MK${t.amount}`)
          .join(" | ");
        lines.push(`REPAID (${repays.length}): ${items}`);
      }
      if (loans.length) {
        const items = loans
          .map((t) => `${fmtTime(t.createdAt)} ${fmtName(t.member)} MK${t.amount}`)
          .join(" | ");
        lines.push(`LOANS OUT (${loans.length}): ${items}`);
      }
      if (disputes.length) {
        const items = disputes
          .map((d) => `${fmtTime(d.createdAt)} ${fmtName(d.member)}`)
          .join(" | ");
        lines.push(`ISSUES (${disputes.length}): ${items}`);
      }

      const totalIn =
        saves.reduce((a, t) => a + t.amount, 0) +
        repays.reduce((a, t) => a + t.amount, 0);
      const totalOut = loans.reduce((a, t) => a + t.amount, 0);
      lines.push(`In: MK${totalIn.toLocaleString()} | Out: MK${totalOut.toLocaleString()}`);

      const header = `MkhondeChain ${dateLabel} — ${s.group.name}`;
      let message = `${header}\n${lines.join("\n")}`;

      // Africa's Talking practical limit ~480 chars — trim gracefully
      if (message.length > 480) {
        message = message.slice(0, 470) + "\n…see dashboard";
      }

      const phone = s.group.leader?.phone;
      if (phone) {
        try {
          await sendSms(phone, message);
          logger.info("DAILY_DIGEST_SENT", {
            groupId,
            hour: s.digestHour,
            saves: saves.length,
            repays: repays.length,
            loans: loans.length,
            disputes: disputes.length,
          });
        } catch (err) {
          logger.error("DAILY_DIGEST_SMS_FAILED", {
            groupId,
            error: err.message,
          });
          // Don't mark lastDigestAt — retry next minute
          continue;
        }
      } else {
        logger.warn("DAILY_DIGEST_NO_LEADER_PHONE", { groupId });
      }

      await prisma.systemSetting.update({
        where: { id: s.id },
        data: { lastDigestAt: now },
      });
    }
  } catch (err) {
    logger.error("DAILY_DIGEST_JOB_ERROR", { error: err.message });
  }
}

// Reconciliation: every day at 02:00 server time
cron.schedule("0 2 * * *", runVaultReconciliation);

// Overdue loans: every day at 07:00 server time
cron.schedule("0 7 * * *", checkOverdueLoans);

// Stuck loan approvals: every 15 minutes
cron.schedule("*/15 * * * *", checkStuckLoanApprovals);

// Digest dispatcher: every minute (fires only at each group's digestHour)
cron.schedule("* * * * *", sendDailyDigests);

module.exports = {
  runVaultReconciliation,
  checkOverdueLoans,
  checkStuckLoanApprovals,
  sendDailyDigests,
};
