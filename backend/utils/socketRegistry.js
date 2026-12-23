// ─────────────────────────────────────────────────────────────
// Socket.IO registry — lets cron jobs (which have no Express req)
// emit real-time events to connected admin dashboards.
// ─────────────────────────────────────────────────────────────

let io = null;

function setIo(instance) {
  io = instance;
}

function getIo() {
  return io;
}

function emitToGroup(groupId, event, payload) {
  if (!io) return;
  io.emit(event, { groupId, ...payload });
}

module.exports = { setIo, getIo, emitToGroup };
