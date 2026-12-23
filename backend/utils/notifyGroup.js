// ─────────────────────────────────────────────────────────────
// notifyGroup — create in-app notifications for a group's admins
// and push them over Socket.IO so the navbar bell updates live.
// ─────────────────────────────────────────────────────────────

const prisma = require("./prismaClient");
const logger = require("./logger");
const { emitToGroup } = require("./socketRegistry");

/**
 * @param {object} opts
 * @param {string} opts.groupId
 * @param {string} opts.type    e.g. "loan_approval_overdue"
 * @param {string} opts.title
 * @param {string} opts.body
 * @param {string} [opts.reference]
 * @param {string} [opts.adminId]  target one admin; omit for whole group
 */
async function notifyGroup({ groupId, type, title, body, reference, adminId }) {
  try {
    const notification = await prisma.notification.create({
      data: {
        groupId,
        adminId: adminId || null,
        type,
        title: title.slice(0, 200),
        body: body.slice(0, 500),
        reference: reference || null,
      },
    });

    emitToGroup(groupId, "notification:new", {
      notification,
    });

    logger.info("NOTIFICATION_CREATED", {
      groupId,
      type,
      reference,
      id: notification.id,
    });
    return notification;
  } catch (err) {
    logger.error("NOTIFY_GROUP_ERROR", { groupId, type, error: err.message });
    return null;
  }
}

module.exports = notifyGroup;
