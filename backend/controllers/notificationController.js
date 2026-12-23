// ─────────────────────────────────────────────────────────────
// Notification Controller — in-app alerts for group admins.
// ─────────────────────────────────────────────────────────────

const prisma = require("../utils/prismaClient");
const logger = require("../utils/logger");

// GET /api/notifications
exports.listNotifications = async (req, res) => {
  try {
    const where = {};
    if (req.admin.role !== "superadmin") {
      if (!req.admin.groupId) {
        return res.status(200).json({ notifications: [], unread: 0 });
      }
      where.groupId = req.admin.groupId;
    }

    const [notifications, unread] = await Promise.all([
      prisma.notification.findMany({
        where,
        orderBy: { createdAt: "desc" },
        take: 30,
      }),
      prisma.notification.count({ where: { ...where, read: false } }),
    ]);

    res.status(200).json({ notifications, unread });
  } catch (err) {
    logger.error("LIST_NOTIFICATIONS_ERROR", { error: err.message });
    res.status(500).json({ error: "Failed to load notifications" });
  }
};

// POST /api/notifications/read
// Body: { ids?: string[] } — omit ids to mark ALL as read (for this scope)
exports.markRead = async (req, res) => {
  try {
    const { ids } = req.body;
    const scope =
      req.admin.role !== "superadmin" && req.admin.groupId
        ? { groupId: req.admin.groupId }
        : {};

    if (Array.isArray(ids) && ids.length > 0) {
      await prisma.notification.updateMany({
        where: { id: { in: ids }, read: false, ...scope },
        data: { read: true },
      });
    } else {
      await prisma.notification.updateMany({
        where: { read: false, ...scope },
        data: { read: true },
      });
    }

    res.status(200).json({ ok: true });
  } catch (err) {
    logger.error("MARK_NOTIFICATIONS_READ_ERROR", { error: err.message });
    res.status(500).json({ error: "Failed to update notifications" });
  }
};
