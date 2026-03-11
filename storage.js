const fs = require("fs");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");

const rawDbPath = process.env.DB_PATH || "./data/app.db";
const dbPath = path.isAbsolute(rawDbPath) ? rawDbPath : path.join(__dirname, rawDbPath);

fs.mkdirSync(path.dirname(dbPath), { recursive: true });

const db = new DatabaseSync(dbPath);
db.exec("PRAGMA journal_mode = WAL;");
db.exec("PRAGMA foreign_keys = ON;");

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    device_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS friendships (
    user_device_id TEXT NOT NULL,
    friend_device_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (user_device_id, friend_device_id),
    FOREIGN KEY(user_device_id) REFERENCES users(device_id) ON DELETE CASCADE,
    FOREIGN KEY(friend_device_id) REFERENCES users(device_id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS friend_invites (
    code TEXT PRIMARY KEY,
    from_device_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    used INTEGER NOT NULL DEFAULT 0,
    used_by_device_id TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY(from_device_id) REFERENCES users(device_id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS rooms (
    room_id TEXT PRIMARY KEY,
    host_device_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    is_active INTEGER NOT NULL DEFAULT 1,
    FOREIGN KEY(host_device_id) REFERENCES users(device_id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS room_members (
    room_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    joined_at TEXT NOT NULL,
    PRIMARY KEY (room_id, device_id),
    FOREIGN KEY(room_id) REFERENCES rooms(room_id) ON DELETE CASCADE,
    FOREIGN KEY(device_id) REFERENCES users(device_id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS room_member_controls (
    room_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    is_muted INTEGER NOT NULL DEFAULT 0,
    is_blocked INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (room_id, device_id),
    FOREIGN KEY(room_id) REFERENCES rooms(room_id) ON DELETE CASCADE,
    FOREIGN KEY(device_id) REFERENCES users(device_id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS room_invites (
    code TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    from_device_id TEXT NOT NULL,
    target_device_id TEXT,
    expires_at INTEGER NOT NULL,
    used INTEGER NOT NULL DEFAULT 0,
    used_by_device_id TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY(room_id) REFERENCES rooms(room_id) ON DELETE CASCADE,
    FOREIGN KEY(from_device_id) REFERENCES users(device_id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS room_messages (
    message_id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    sender_device_id TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY(room_id) REFERENCES rooms(room_id) ON DELETE CASCADE,
    FOREIGN KEY(sender_device_id) REFERENCES users(device_id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_friendships_user ON friendships(user_device_id);
  CREATE INDEX IF NOT EXISTS idx_friend_invites_expires ON friend_invites(expires_at);
  CREATE INDEX IF NOT EXISTS idx_room_invites_expires ON room_invites(expires_at);
  CREATE INDEX IF NOT EXISTS idx_room_members_room ON room_members(room_id);
  CREATE INDEX IF NOT EXISTS idx_room_controls_room ON room_member_controls(room_id);
  CREATE INDEX IF NOT EXISTS idx_room_messages_room_created ON room_messages(room_id, created_at DESC);
`);

const stmts = {
  getUser: db.prepare("SELECT * FROM users WHERE device_id = ?"),
  createUser: db.prepare(
    "INSERT INTO users (device_id, name, created_at, last_seen_at) VALUES (?, ?, ?, ?)"
  ),
  updateUserName: db.prepare("UPDATE users SET name = ?, last_seen_at = ? WHERE device_id = ?"),
  touchUser: db.prepare("UPDATE users SET last_seen_at = ? WHERE device_id = ?"),

  getFriendIds: db.prepare("SELECT friend_device_id FROM friendships WHERE user_device_id = ?"),
  addFriendshipOneWay: db.prepare(
    "INSERT OR IGNORE INTO friendships (user_device_id, friend_device_id, created_at) VALUES (?, ?, ?)"
  ),
  isFriend: db.prepare(
    "SELECT 1 FROM friendships WHERE user_device_id = ? AND friend_device_id = ? LIMIT 1"
  ),

  createFriendInvite: db.prepare(
    "INSERT INTO friend_invites (code, from_device_id, expires_at, used, used_by_device_id, created_at) VALUES (?, ?, ?, 0, NULL, ?)"
  ),
  getFriendInvite: db.prepare("SELECT * FROM friend_invites WHERE code = ?"),
  useFriendInvite: db.prepare(
    "UPDATE friend_invites SET used = 1, used_by_device_id = ? WHERE code = ? AND used = 0"
  ),

  createRoom: db.prepare(
    "INSERT INTO rooms (room_id, host_device_id, created_at, is_active) VALUES (?, ?, ?, 1)"
  ),
  getRoom: db.prepare("SELECT * FROM rooms WHERE room_id = ?"),
  setRoomActive: db.prepare("UPDATE rooms SET is_active = ? WHERE room_id = ?"),

  addRoomMember: db.prepare(
    "INSERT OR IGNORE INTO room_members (room_id, device_id, joined_at) VALUES (?, ?, ?)"
  ),
  removeRoomMember: db.prepare("DELETE FROM room_members WHERE room_id = ? AND device_id = ?"),
  getRoomMemberIds: db.prepare("SELECT device_id FROM room_members WHERE room_id = ?"),
  roomMemberCount: db.prepare("SELECT COUNT(*) AS c FROM room_members WHERE room_id = ?"),
  roomHasMember: db.prepare(
    "SELECT 1 FROM room_members WHERE room_id = ? AND device_id = ? LIMIT 1"
  ),

  createRoomInvite: db.prepare(
    "INSERT INTO room_invites (code, room_id, from_device_id, target_device_id, expires_at, used, used_by_device_id, created_at) VALUES (?, ?, ?, ?, ?, 0, NULL, ?)"
  ),
  getRoomInvite: db.prepare("SELECT * FROM room_invites WHERE code = ?"),
  useRoomInvite: db.prepare(
    "UPDATE room_invites SET used = 1, used_by_device_id = ? WHERE code = ? AND used = 0"
  ),

  upsertRoomMemberMuted: db.prepare(
    "INSERT INTO room_member_controls (room_id, device_id, is_muted, is_blocked, updated_at) VALUES (?, ?, ?, 0, ?) ON CONFLICT(room_id, device_id) DO UPDATE SET is_muted = excluded.is_muted, updated_at = excluded.updated_at"
  ),
  upsertRoomMemberBlocked: db.prepare(
    "INSERT INTO room_member_controls (room_id, device_id, is_muted, is_blocked, updated_at) VALUES (?, ?, 0, ?, ?) ON CONFLICT(room_id, device_id) DO UPDATE SET is_blocked = excluded.is_blocked, updated_at = excluded.updated_at"
  ),
  getRoomMemberControl: db.prepare(
    "SELECT is_muted, is_blocked FROM room_member_controls WHERE room_id = ? AND device_id = ?"
  ),
  getRoomMemberControls: db.prepare(
    "SELECT device_id, is_muted, is_blocked FROM room_member_controls WHERE room_id = ?"
  ),

  createRoomMessage: db.prepare(
    "INSERT INTO room_messages (message_id, room_id, sender_device_id, content, created_at) VALUES (?, ?, ?, ?, ?)"
  ),
  getRecentRoomMessages: db.prepare(
    "SELECT * FROM room_messages WHERE room_id = ? ORDER BY created_at DESC LIMIT ?"
  ),

  cleanupFriendInvites: db.prepare("DELETE FROM friend_invites WHERE used = 1 OR expires_at < ?"),
  cleanupRoomInvites: db.prepare("DELETE FROM room_invites WHERE used = 1 OR expires_at < ?"),
};

function mapUser(row) {
  if (!row) return null;
  return {
    deviceId: row.device_id,
    name: row.name,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
  };
}

function createOrUpdateUser(deviceId, name) {
  const now = new Date().toISOString();
  const existing = stmts.getUser.get(deviceId);

  if (!existing) {
    stmts.createUser.run(deviceId, name, now, now);
  } else {
    stmts.updateUserName.run(name, now, deviceId);
  }

  return getUser(deviceId);
}

function getUser(deviceId) {
  return mapUser(stmts.getUser.get(deviceId));
}

function touchUser(deviceId) {
  const now = new Date().toISOString();
  stmts.touchUser.run(now, deviceId);
}

function getFriendIds(deviceId) {
  return stmts.getFriendIds.all(deviceId).map((r) => r.friend_device_id);
}

function addFriendship(a, b) {
  const now = new Date().toISOString();
  db.exec("BEGIN");
  try {
    stmts.addFriendshipOneWay.run(a, b, now);
    stmts.addFriendshipOneWay.run(b, a, now);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

function isFriend(a, b) {
  return Boolean(stmts.isFriend.get(a, b));
}

function createFriendInvite(code, fromDeviceId, expiresAt) {
  const now = new Date().toISOString();
  stmts.createFriendInvite.run(code, fromDeviceId, expiresAt, now);
}

function getFriendInvite(code) {
  const row = stmts.getFriendInvite.get(code);
  if (!row) return null;
  return {
    code: row.code,
    fromDeviceId: row.from_device_id,
    expiresAt: row.expires_at,
    used: row.used === 1,
    usedByDeviceId: row.used_by_device_id,
    createdAt: row.created_at,
  };
}

function markFriendInviteUsed(code, usedByDeviceId) {
  const result = stmts.useFriendInvite.run(usedByDeviceId, code);
  return (result.changes || 0) > 0;
}

function createRoom(roomId, hostDeviceId) {
  const now = new Date().toISOString();
  stmts.createRoom.run(roomId, hostDeviceId, now);
}

function getRoom(roomId) {
  const row = stmts.getRoom.get(roomId);
  if (!row) return null;
  return {
    roomId: row.room_id,
    hostDeviceId: row.host_device_id,
    createdAt: row.created_at,
    isActive: row.is_active === 1,
  };
}

function setRoomActive(roomId, active) {
  stmts.setRoomActive.run(active ? 1 : 0, roomId);
}

function addRoomMember(roomId, deviceId) {
  const now = new Date().toISOString();
  stmts.addRoomMember.run(roomId, deviceId, now);
}

function removeRoomMember(roomId, deviceId) {
  stmts.removeRoomMember.run(roomId, deviceId);
}

function hasRoomMember(roomId, deviceId) {
  return Boolean(stmts.roomHasMember.get(roomId, deviceId));
}

function getRoomMemberIds(roomId) {
  return stmts.getRoomMemberIds.all(roomId).map((r) => r.device_id);
}

function roomMemberCount(roomId) {
  const row = stmts.roomMemberCount.get(roomId);
  return row ? row.c : 0;
}

function createRoomInvite(code, roomId, fromDeviceId, targetDeviceId, expiresAt) {
  const now = new Date().toISOString();
  stmts.createRoomInvite.run(code, roomId, fromDeviceId, targetDeviceId || null, expiresAt, now);
}

function getRoomInvite(code) {
  const row = stmts.getRoomInvite.get(code);
  if (!row) return null;
  return {
    code: row.code,
    roomId: row.room_id,
    fromDeviceId: row.from_device_id,
    targetDeviceId: row.target_device_id,
    expiresAt: row.expires_at,
    used: row.used === 1,
    usedByDeviceId: row.used_by_device_id,
    createdAt: row.created_at,
  };
}

function markRoomInviteUsed(code, usedByDeviceId) {
  const result = stmts.useRoomInvite.run(usedByDeviceId, code);
  return (result.changes || 0) > 0;
}

function setRoomMemberMuted(roomId, deviceId, muted) {
  const now = new Date().toISOString();
  stmts.upsertRoomMemberMuted.run(roomId, deviceId, muted ? 1 : 0, now);
}

function setRoomMemberBlocked(roomId, deviceId, blocked) {
  const now = new Date().toISOString();
  stmts.upsertRoomMemberBlocked.run(roomId, deviceId, blocked ? 1 : 0, now);
}

function getRoomMemberControl(roomId, deviceId) {
  const row = stmts.getRoomMemberControl.get(roomId, deviceId);
  if (!row) {
    return { muted: false, blocked: false };
  }
  return {
    muted: row.is_muted === 1,
    blocked: row.is_blocked === 1,
  };
}

function getRoomMemberControlsMap(roomId) {
  const rows = stmts.getRoomMemberControls.all(roomId);
  const map = new Map();
  for (const row of rows) {
    map.set(row.device_id, {
      muted: row.is_muted === 1,
      blocked: row.is_blocked === 1,
    });
  }
  return map;
}

function createRoomMessage(messageId, roomId, senderDeviceId, content, createdAt) {
  stmts.createRoomMessage.run(messageId, roomId, senderDeviceId, content, createdAt);
}

function getRecentRoomMessages(roomId, limit) {
  return stmts.getRecentRoomMessages.all(roomId, limit).map((row) => ({
    messageId: row.message_id,
    roomId: row.room_id,
    senderDeviceId: row.sender_device_id,
    content: row.content,
    createdAt: row.created_at,
  }));
}

function cleanupInvites(nowMs) {
  stmts.cleanupFriendInvites.run(nowMs);
  stmts.cleanupRoomInvites.run(nowMs);
}

module.exports = {
  dbPath,
  createOrUpdateUser,
  getUser,
  touchUser,
  getFriendIds,
  addFriendship,
  isFriend,
  createFriendInvite,
  getFriendInvite,
  markFriendInviteUsed,
  createRoom,
  getRoom,
  setRoomActive,
  addRoomMember,
  removeRoomMember,
  hasRoomMember,
  getRoomMemberIds,
  roomMemberCount,
  createRoomInvite,
  getRoomInvite,
  markRoomInviteUsed,
  setRoomMemberMuted,
  setRoomMemberBlocked,
  getRoomMemberControl,
  getRoomMemberControlsMap,
  createRoomMessage,
  getRecentRoomMessages,
  cleanupInvites,
};
