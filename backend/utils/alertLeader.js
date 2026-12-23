// ─────────────────────────────────────────────────────────────
// alertLeader — SMS the designated group leader.
// Used for disputes, stuck loan approvals, and other urgent events.
// ─────────────────────────────────────────────────────────────

const prisma = require("./prismaClient");
const sendSms = require("./africasTalkingSms");
const logger = require("./logger");

/**
 * Send an SMS to the leader of a group (falls back to all group
 * admins if the leader has no phone). Never throws — logs failures.
 */
async function alertLeader(groupId, subject, body) {
  try {
    const group = await prisma.group.findUnique({
      where: { id: groupId },
      include: { leader: true },
    });
    if (!group) return false;

    const recipients = [];
    if (group.leader?.phone) {
      recipients.push(group.leader.phone);
    } else {
      // Leader has no phone — try any active admin in the group
      const admins = await prisma.admin.findMany({
        where: { groupId, status: "active", phone: { not: null } },
        select: { phone: true },
      });
      admins.forEach((a) => recipients.push(a.phone));
    }

    if (recipients.length === 0) {
      logger.warn("ALERT_LEADER_NO_PHONE", { groupId, subject });
      return false;
    }

    const message = `MkhondeChain: ${subject}\n${body}`.slice(0, 480);
    let sent = 0;
    for (const phone of recipients) {
      try {
        await sendSms(phone, message);
        sent++;
      } catch (err) {
        logger.error("ALERT_LEADER_SMS_FAILED", {
          groupId,
          phone,
          subject,
          error: err.message,
        });
      }
    }
    return sent > 0;
  } catch (err) {
    logger.error("ALERT_LEADER_ERROR", { groupId, subject, error: err.message });
    return false;
  }
}

module.exports = alertLeader;
