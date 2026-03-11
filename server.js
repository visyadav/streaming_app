require("dotenv").config();

const fs = require("fs");
const path = require("path");
const http = require("http");
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const jwt = require("jsonwebtoken");
const multer = require("multer");
const { v4: uuidv4 } = require("uuid");
const { Server } = require("socket.io");
const storage = require("./storage");

const PORT = Number(process.env.PORT || 3000);
const JWT_SECRET = process.env.JWT_SECRET || "dev-secret-change-me";
const APP_ORIGIN = process.env.APP_ORIGIN || `http://localhost:${PORT}`;
const INVITE_TTL_MINUTES = Number(process.env.INVITE_TTL_MINUTES || 30);
const ROOM_INVITE_TTL_MINUTES = Number(process.env.ROOM_INVITE_TTL_MINUTES || 30);
const MAX_CHAT_MESSAGE_LENGTH = 500;
const MAX_CHAT_CAPTION_LENGTH = 200;
const MAX_UPLOAD_SIZE_BYTES = 7 * 1024 * 1024;

const STUN_URLS = (process.env.STUN_URLS || "stun:stun.l.google.com:19302")
  .split(",")
  .map((u) => u.trim())
  .filter(Boolean);
const TURN_URLS = (process.env.TURN_URL || "")
  .split(",")
  .map((u) => u.trim())
  .filter(Boolean);
const TURN_USERNAME = (process.env.TURN_USERNAME || "").trim();
const TURN_CREDENTIAL = (process.env.TURN_CREDENTIAL || "").trim();

const allowedOrigins = APP_ORIGIN.split(",").map((o) => o.trim()).filter(Boolean);

const socketToUser = new Map();
const userSockets = new Map();

const uploadDir = path.join(__dirname, "uploads");
fs.mkdirSync(uploadDir, { recursive: true });

const ALLOWED_UPLOAD_MIME = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
  "image/avif",
]);

const MIME_TO_EXT = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/avif": ".avif",
};

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadDir),
    filename: (_req, file, cb) => {
      const ext = MIME_TO_EXT[file.mimetype] || path.extname(file.originalname || "") || ".bin";
      cb(null, `${Date.now()}-${uuidv4()}${ext.toLowerCase()}`);
    },
  }),
  limits: { fileSize: MAX_UPLOAD_SIZE_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_UPLOAD_MIME.has(file.mimetype)) {
      cb(null, true);
      return;
    }
    cb(new Error("Unsupported file type"));
  },
});

const rtcIceServers = STUN_URLS.length ? [{ urls: STUN_URLS }] : [];
if (TURN_URLS.length && TURN_USERNAME && TURN_CREDENTIAL) {
  rtcIceServers.push({
    urls: TURN_URLS.length === 1 ? TURN_URLS[0] : TURN_URLS,
    username: TURN_USERNAME,
    credential: TURN_CREDENTIAL,
  });
}

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: allowedOrigins,
    methods: ["GET", "POST"],
  },
});

app.use(
  helmet({
    crossOriginEmbedderPolicy: false,
    contentSecurityPolicy: false,
  })
);
app.use(
  cors({
    origin(origin, cb) {
      if (!origin || allowedOrigins.includes(origin)) {
        return cb(null, true);
      }
      return cb(new Error("Origin not allowed"));
    },
  })
);
app.use(express.json({ limit: "1mb" }));
app.use(
  rateLimit({
    windowMs: 60 * 1000,
    max: 150,
    standardHeaders: true,
    legacyHeaders: false,
  })
);

app.use("/uploads", express.static(uploadDir));

function randomCode(prefix = "", len = 8) {
  return `${prefix}${Math.random().toString(36).slice(2, 2 + len).toUpperCase()}`;
}

function signSession(user) {
  return jwt.sign(
    {
      deviceId: user.deviceId,
      name: user.name,
    },
    JWT_SECRET,
    { expiresIn: "30d" }
  );
}

function verifyToken(token) {
  return jwt.verify(token, JWT_SECRET);
}

function getBearerToken(req) {
  const h = req.headers.authorization || "";
  if (!h.startsWith("Bearer ")) {
    return null;
  }
  return h.slice(7).trim();
}

function touchUser(deviceId) {
  storage.touchUser(deviceId);
}

function isOnline(deviceId) {
  const sockets = userSockets.get(deviceId);
  return Boolean(sockets && sockets.size > 0);
}

function serializeFriend(deviceId) {
  const user = storage.getUser(deviceId);
  if (!user) {
    return null;
  }

  return {
    deviceId: user.deviceId,
    name: user.name,
    online: isOnline(deviceId),
  };
}

function serializeRoomMember(roomId, deviceId, controlsMap = null) {
  const base = serializeFriend(deviceId);
  if (!base) {
    return null;
  }

  const control = controlsMap ? controlsMap.get(deviceId) || { muted: false, blocked: false } : storage.getRoomMemberControl(roomId, deviceId);

  return {
    ...base,
    muted: Boolean(control.muted),
    blocked: Boolean(control.blocked),
  };
}

function buildRoomMembers(roomId) {
  const controlsMap = storage.getRoomMemberControlsMap(roomId);
  return storage
    .getRoomMemberIds(roomId)
    .map((deviceId) => serializeRoomMember(roomId, deviceId, controlsMap))
    .filter(Boolean);
}

function buildBlockedUsers(roomId) {
  const controlsMap = storage.getRoomMemberControlsMap(roomId);
  const memberIds = new Set(storage.getRoomMemberIds(roomId));
  const blocked = [];

  for (const [deviceId, control] of controlsMap.entries()) {
    if (control.blocked && !memberIds.has(deviceId)) {
      const user = serializeFriend(deviceId) || {
        deviceId,
        name: `User ${String(deviceId).slice(0, 8)}`,
        online: false,
      };
      blocked.push({ ...user, blocked: true });
    }
  }

  return blocked;
}

function toPublicUser(user) {
  return {
    deviceId: user.deviceId,
    name: user.name,
    createdAt: user.createdAt,
  };
}

function createUniqueCode(prefix, size, createFn) {
  for (let i = 0; i < 6; i += 1) {
    const code = randomCode(prefix, size);
    try {
      createFn(code);
      return code;
    } catch (err) {
      if (!`${err.message || ""}`.includes("UNIQUE")) {
        throw err;
      }
    }
  }
  throw new Error("Could not generate unique code");
}

function roomAccessGuard(roomId, deviceId) {
  const room = storage.getRoom(roomId);
  if (!room || !room.isActive) {
    return { ok: false, status: 404, error: "Room not found" };
  }

  if (!storage.hasRoomMember(roomId, deviceId)) {
    return { ok: false, status: 403, error: "Not allowed" };
  }

  const control = storage.getRoomMemberControl(roomId, deviceId);
  if (control.blocked) {
    return { ok: false, status: 403, error: "You are blocked from this room" };
  }

  return { ok: true, room };
}

function decodeMessageContent(raw) {
  if (!raw) {
    return { type: "text", text: "" };
  }

  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && typeof parsed.type === "string") {
      return parsed;
    }
  } catch (_err) {
  }

  return { type: "text", text: `${raw}` };
}

function isValidMediaUrl(url) {
  if (!url || typeof url !== "string") return false;
  if (url.startsWith("/uploads/")) return true;

  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch (_err) {
    return false;
  }
}

function normalizeMessagePayload(input) {
  if (typeof input === "string") {
    const text = input.trim().slice(0, MAX_CHAT_MESSAGE_LENGTH);
    if (!text) return null;
    return { type: "text", text };
  }

  if (!input || typeof input !== "object") {
    return null;
  }

  const type = `${input.type || "text"}`.trim().toLowerCase();

  if (type === "text") {
    const text = `${input.text || ""}`.trim().slice(0, MAX_CHAT_MESSAGE_LENGTH);
    if (!text) return null;
    return { type: "text", text };
  }

  if (type === "image" || type === "gif") {
    const url = `${input.url || ""}`.trim();
    if (!isValidMediaUrl(url)) {
      return null;
    }

    const caption = `${input.caption || ""}`.trim().slice(0, MAX_CHAT_CAPTION_LENGTH);
    return {
      type,
      url,
      caption,
    };
  }

  return null;
}

function formatStoredMessage(record) {
  const sender = serializeFriend(record.senderDeviceId) || {
    deviceId: record.senderDeviceId,
    name: "Unknown",
    online: false,
  };

  return {
    messageId: record.messageId,
    roomId: record.roomId,
    createdAt: record.createdAt,
    sender,
    message: normalizeMessagePayload(decodeMessageContent(record.content)) || {
      type: "text",
      text: "",
    },
  };
}

function emitRoomMembers(roomId) {
  const room = storage.getRoom(roomId);
  if (!room || !room.isActive) {
    return;
  }

  io.to(`room:${roomId}`).emit("room:members", {
    roomId,
    members: buildRoomMembers(roomId),
    blockedUsers: buildBlockedUsers(roomId),
  });
}

function forceUserLeaveRoom(roomId, targetDeviceId, reason) {
  const room = storage.getRoom(roomId);
  if (!room || !room.isActive) {
    return;
  }

  const wasMember = storage.hasRoomMember(roomId, targetDeviceId);
  if (!wasMember) {
    return;
  }

  storage.removeRoomMember(roomId, targetDeviceId);

  const socketIds = userSockets.get(targetDeviceId);
  if (socketIds) {
    for (const socketId of socketIds) {
      const targetSocket = io.sockets.sockets.get(socketId);
      if (targetSocket) {
        targetSocket.leave(`room:${roomId}`);
      }
    }
  }

  io.to(`user:${targetDeviceId}`).emit("room:removed", {
    roomId,
    reason,
  });

  io.to(`room:${roomId}`).emit("room:user-left", serializeFriend(targetDeviceId));

  if (!storage.roomMemberCount(roomId)) {
    storage.setRoomActive(roomId, false);
    return;
  }

  emitRoomMembers(roomId);
}

function isHost(room, userDeviceId) {
  return room.hostDeviceId === userDeviceId;
}

function authMiddleware(req, res, next) {
  const token = getBearerToken(req);
  if (!token) {
    return res.status(401).json({ error: "Missing token" });
  }

  try {
    const decoded = verifyToken(token);
    if (!decoded.deviceId) {
      return res.status(401).json({ error: "Invalid session" });
    }

    const user = storage.getUser(decoded.deviceId);
    if (!user) {
      return res.status(401).json({ error: "Invalid session" });
    }

    req.user = user;
    touchUser(decoded.deviceId);
    next();
  } catch (err) {
    return res.status(401).json({ error: "Invalid or expired token" });
  }
}

app.post("/api/session/init", (req, res) => {
  const nameRaw = `${req.body?.name || ""}`.trim();
  const name = nameRaw.slice(0, 30) || "Guest";
  const existingToken = `${req.body?.token || ""}`.trim();

  let deviceId;
  if (existingToken) {
    try {
      const decoded = verifyToken(existingToken);
      if (decoded.deviceId && storage.getUser(decoded.deviceId)) {
        deviceId = decoded.deviceId;
      }
    } catch (_err) {
      deviceId = undefined;
    }
  }

  if (!deviceId) {
    deviceId = uuidv4();
  }

  const user = storage.createOrUpdateUser(deviceId, name);
  const token = signSession(user);

  return res.json({ token, user: toPublicUser(user) });
});

app.get("/api/session/me", authMiddleware, (req, res) => {
  const friendIds = storage.getFriendIds(req.user.deviceId);
  return res.json({
    user: toPublicUser(req.user),
    friends: friendIds.map(serializeFriend).filter(Boolean),
  });
});

app.get("/api/rtc-config", authMiddleware, (_req, res) => {
  return res.json({
    iceServers: rtcIceServers,
  });
});

app.post("/api/uploads/image", authMiddleware, (req, res) => {
  upload.single("file")(req, res, (err) => {
    if (err) {
      return res.status(400).json({ error: err.message || "Upload failed" });
    }

    if (!req.file) {
      return res.status(400).json({ error: "Missing file" });
    }

    const relativeUrl = `/uploads/${req.file.filename}`;
    return res.json({
      url: relativeUrl,
      type: req.file.mimetype === "image/gif" ? "gif" : "image",
      size: req.file.size,
    });
  });
});

app.post("/api/friends/invites", authMiddleware, (req, res) => {
  const expiresAt = Date.now() + INVITE_TTL_MINUTES * 60 * 1000;
  const code = createUniqueCode("F-", 10, (value) => {
    storage.createFriendInvite(value, req.user.deviceId, expiresAt);
  });

  return res.json({ code, expiresAt });
});

app.post("/api/friends/accept", authMiddleware, (req, res) => {
  const code = `${req.body?.code || ""}`.trim().toUpperCase();
  const invite = storage.getFriendInvite(code);

  if (!invite) {
    return res.status(404).json({ error: "Invite not found" });
  }
  if (invite.used || invite.expiresAt < Date.now()) {
    return res.status(400).json({ error: "Invite expired or already used" });
  }
  if (invite.fromDeviceId === req.user.deviceId) {
    return res.status(400).json({ error: "You cannot add yourself" });
  }

  const changed = storage.markFriendInviteUsed(code, req.user.deviceId);
  if (!changed) {
    return res.status(409).json({ error: "Invite was already used" });
  }

  storage.addFriendship(invite.fromDeviceId, req.user.deviceId);

  io.to(`user:${invite.fromDeviceId}`).emit("friend:added", serializeFriend(req.user.deviceId));
  io.to(`user:${req.user.deviceId}`).emit("friend:added", serializeFriend(invite.fromDeviceId));

  return res.json({ ok: true });
});

app.get("/api/friends", authMiddleware, (req, res) => {
  const friendIds = storage.getFriendIds(req.user.deviceId);
  return res.json({ friends: friendIds.map(serializeFriend).filter(Boolean) });
});

app.post("/api/rooms/start", authMiddleware, (req, res) => {
  const targetFriendId = `${req.body?.friendDeviceId || ""}`.trim();

  if (targetFriendId && !storage.isFriend(req.user.deviceId, targetFriendId)) {
    return res.status(403).json({ error: "Target must be a friend" });
  }

  const roomId = uuidv4();
  storage.createRoom(roomId, req.user.deviceId);
  storage.addRoomMember(roomId, req.user.deviceId);

  const expiresAt = Date.now() + ROOM_INVITE_TTL_MINUTES * 60 * 1000;
  const code = createUniqueCode("R-", 10, (value) => {
    storage.createRoomInvite(value, roomId, req.user.deviceId, targetFriendId || null, expiresAt);
  });

  if (targetFriendId) {
    io.to(`user:${targetFriendId}`).emit("room:invite", {
      code,
      from: serializeFriend(req.user.deviceId),
      roomId,
      expiresAt,
    });
  }

  return res.json({ roomId, code, expiresAt, targetDeviceId: targetFriendId || null });
});

app.post("/api/rooms/:roomId/invites", authMiddleware, (req, res) => {
  const roomId = req.params.roomId;
  const room = storage.getRoom(roomId);

  if (!room || !room.isActive) {
    return res.status(404).json({ error: "Room not found" });
  }
  if (!isHost(room, req.user.deviceId)) {
    return res.status(403).json({ error: "Only host can create room invites" });
  }

  const targetFriendId = `${req.body?.friendDeviceId || ""}`.trim();
  if (targetFriendId && !storage.isFriend(req.user.deviceId, targetFriendId)) {
    return res.status(403).json({ error: "Target must be a friend" });
  }

  if (targetFriendId) {
    const targetControl = storage.getRoomMemberControl(roomId, targetFriendId);
    if (targetControl.blocked) {
      return res.status(403).json({ error: "User is blocked in this room" });
    }
  }

  const expiresAt = Date.now() + ROOM_INVITE_TTL_MINUTES * 60 * 1000;
  const code = createUniqueCode("R-", 10, (value) => {
    storage.createRoomInvite(value, roomId, req.user.deviceId, targetFriendId || null, expiresAt);
  });

  if (targetFriendId) {
    io.to(`user:${targetFriendId}`).emit("room:invite", {
      code,
      from: serializeFriend(req.user.deviceId),
      roomId,
      expiresAt,
    });
  }

  return res.json({ roomId, code, expiresAt, targetDeviceId: targetFriendId || null });
});

app.post("/api/rooms/join", authMiddleware, (req, res) => {
  const code = `${req.body?.code || ""}`.trim().toUpperCase();
  const invite = storage.getRoomInvite(code);

  if (!invite) {
    return res.status(404).json({ error: "Room invite not found" });
  }
  if (invite.used || invite.expiresAt < Date.now()) {
    return res.status(400).json({ error: "Room invite expired or already used" });
  }
  if (invite.targetDeviceId && invite.targetDeviceId !== req.user.deviceId) {
    return res.status(403).json({ error: "This invite is for another friend" });
  }

  const room = storage.getRoom(invite.roomId);
  if (!room || !room.isActive) {
    return res.status(404).json({ error: "Room no longer exists" });
  }

  const control = storage.getRoomMemberControl(room.roomId, req.user.deviceId);
  if (control.blocked) {
    return res.status(403).json({ error: "You are blocked from this room" });
  }

  const changed = storage.markRoomInviteUsed(code, req.user.deviceId);
  if (!changed) {
    return res.status(409).json({ error: "Room invite was already used" });
  }

  storage.addRoomMember(room.roomId, req.user.deviceId);

  io.to(`user:${room.hostDeviceId}`).emit("room:joined", {
    roomId: room.roomId,
    friend: serializeFriend(req.user.deviceId),
  });

  return res.json({ roomId: room.roomId, hostDeviceId: room.hostDeviceId });
});

app.get("/api/rooms/:roomId", authMiddleware, (req, res) => {
  const access = roomAccessGuard(req.params.roomId, req.user.deviceId);
  if (!access.ok) {
    return res.status(access.status).json({ error: access.error });
  }

  return res.json({
    roomId: access.room.roomId,
    hostDeviceId: access.room.hostDeviceId,
    members: buildRoomMembers(access.room.roomId),
    blockedUsers: buildBlockedUsers(access.room.roomId),
  });
});

app.get("/api/rooms/:roomId/messages", authMiddleware, (req, res) => {
  const access = roomAccessGuard(req.params.roomId, req.user.deviceId);
  if (!access.ok) {
    return res.status(access.status).json({ error: access.error });
  }

  const rawLimit = Number.parseInt(`${req.query.limit || "50"}`, 10);
  const limit = Math.max(1, Math.min(Number.isNaN(rawLimit) ? 50 : rawLimit, 200));

  const messages = storage.getRecentRoomMessages(access.room.roomId, limit).reverse().map(formatStoredMessage);
  return res.json({ messages });
});

app.post("/api/rooms/:roomId/members/:memberId/mute", authMiddleware, (req, res) => {
  const roomId = req.params.roomId;
  const memberId = req.params.memberId;
  const room = storage.getRoom(roomId);

  if (!room || !room.isActive) {
    return res.status(404).json({ error: "Room not found" });
  }
  if (!isHost(room, req.user.deviceId)) {
    return res.status(403).json({ error: "Only host can manage members" });
  }
  if (memberId === room.hostDeviceId) {
    return res.status(400).json({ error: "Host cannot be muted" });
  }

  const muted = Boolean(req.body?.muted);
  storage.setRoomMemberMuted(roomId, memberId, muted);

  io.to(`user:${memberId}`).emit("room:moderation", {
    roomId,
    type: "mute",
    muted,
  });

  emitRoomMembers(roomId);

  return res.json({ ok: true, roomId, memberId, muted });
});

app.post("/api/rooms/:roomId/members/:memberId/remove", authMiddleware, (req, res) => {
  const roomId = req.params.roomId;
  const memberId = req.params.memberId;
  const room = storage.getRoom(roomId);

  if (!room || !room.isActive) {
    return res.status(404).json({ error: "Room not found" });
  }
  if (!isHost(room, req.user.deviceId)) {
    return res.status(403).json({ error: "Only host can manage members" });
  }
  if (memberId === room.hostDeviceId) {
    return res.status(400).json({ error: "Host cannot be removed" });
  }

  forceUserLeaveRoom(roomId, memberId, "removed");

  return res.json({ ok: true, roomId, memberId, removed: true });
});

app.post("/api/rooms/:roomId/members/:memberId/block", authMiddleware, (req, res) => {
  const roomId = req.params.roomId;
  const memberId = req.params.memberId;
  const room = storage.getRoom(roomId);

  if (!room || !room.isActive) {
    return res.status(404).json({ error: "Room not found" });
  }
  if (!isHost(room, req.user.deviceId)) {
    return res.status(403).json({ error: "Only host can manage members" });
  }
  if (memberId === room.hostDeviceId) {
    return res.status(400).json({ error: "Host cannot be blocked" });
  }

  const blocked = Boolean(req.body?.blocked);
  storage.setRoomMemberBlocked(roomId, memberId, blocked);

  if (blocked) {
    forceUserLeaveRoom(roomId, memberId, "blocked");
  }

  io.to(`user:${memberId}`).emit("room:moderation", {
    roomId,
    type: "block",
    blocked,
  });

  emitRoomMembers(roomId);

  return res.json({ ok: true, roomId, memberId, blocked });
});

app.use(express.static(path.join(__dirname, "public")));

io.use((socket, next) => {
  const token = socket.handshake.auth?.token;
  if (!token) {
    return next(new Error("Missing token"));
  }

  try {
    const decoded = verifyToken(token);
    if (!decoded.deviceId || !storage.getUser(decoded.deviceId)) {
      return next(new Error("Invalid token"));
    }

    socket.data.deviceId = decoded.deviceId;
    touchUser(decoded.deviceId);
    return next();
  } catch (err) {
    return next(new Error("Invalid token"));
  }
});

function addUserSocket(deviceId, socketId) {
  if (!userSockets.has(deviceId)) {
    userSockets.set(deviceId, new Set());
  }
  userSockets.get(deviceId).add(socketId);
}

function removeUserSocket(deviceId, socketId) {
  const sockets = userSockets.get(deviceId);
  if (!sockets) {
    return;
  }

  sockets.delete(socketId);
  if (!sockets.size) {
    userSockets.delete(deviceId);
  }
}

io.on("connection", (socket) => {
  const deviceId = socket.data.deviceId;
  socketToUser.set(socket.id, deviceId);
  addUserSocket(deviceId, socket.id);
  socket.join(`user:${deviceId}`);

  socket.on("room:join", ({ roomId }) => {
    const access = roomAccessGuard(roomId, deviceId);
    if (!access.ok) {
      socket.emit("room:error", { message: "Room access denied" });
      return;
    }

    socket.join(`room:${roomId}`);
    emitRoomMembers(roomId);
    socket.to(`room:${roomId}`).emit("room:user-joined", serializeFriend(deviceId));
  });

  socket.on("room:leave", ({ roomId }) => {
    const room = storage.getRoom(roomId);
    if (!room || !room.isActive) {
      return;
    }

    const wasMember = storage.hasRoomMember(roomId, deviceId);
    if (!wasMember) {
      socket.leave(`room:${roomId}`);
      return;
    }

    storage.removeRoomMember(roomId, deviceId);
    socket.leave(`room:${roomId}`);

    io.to(`room:${roomId}`).emit("room:user-left", serializeFriend(deviceId));

    if (!storage.roomMemberCount(roomId)) {
      storage.setRoomActive(roomId, false);
      return;
    }

    emitRoomMembers(roomId);
  });

  socket.on("chat:send", ({ roomId, text, message }) => {
    const room = storage.getRoom(roomId);
    if (!room || !room.isActive || !storage.hasRoomMember(roomId, deviceId)) {
      return;
    }

    const control = storage.getRoomMemberControl(roomId, deviceId);
    if (control.blocked) {
      return;
    }

    if (control.muted) {
      socket.emit("chat:error", { message: "You are muted by the host in this room." });
      return;
    }

    const payload = normalizeMessagePayload(message || text);
    if (!payload) {
      return;
    }

    const messageId = uuidv4();
    const createdAt = new Date().toISOString();
    storage.createRoomMessage(messageId, roomId, deviceId, JSON.stringify(payload), createdAt);

    io.to(`room:${roomId}`).emit("chat:message", {
      messageId,
      roomId,
      createdAt,
      sender: serializeFriend(deviceId),
      message: payload,
    });
  });

  socket.on("webrtc:offer", ({ roomId, targetDeviceId, sdp }) => {
    const room = storage.getRoom(roomId);
    if (
      !room ||
      !room.isActive ||
      !storage.hasRoomMember(roomId, deviceId) ||
      !storage.hasRoomMember(roomId, targetDeviceId)
    ) {
      return;
    }

    io.to(`user:${targetDeviceId}`).emit("webrtc:offer", {
      roomId,
      fromDeviceId: deviceId,
      sdp,
    });
  });

  socket.on("webrtc:answer", ({ roomId, targetDeviceId, sdp }) => {
    const room = storage.getRoom(roomId);
    if (
      !room ||
      !room.isActive ||
      !storage.hasRoomMember(roomId, deviceId) ||
      !storage.hasRoomMember(roomId, targetDeviceId)
    ) {
      return;
    }

    io.to(`user:${targetDeviceId}`).emit("webrtc:answer", {
      roomId,
      fromDeviceId: deviceId,
      sdp,
    });
  });

  socket.on("webrtc:ice-candidate", ({ roomId, targetDeviceId, candidate }) => {
    const room = storage.getRoom(roomId);
    if (
      !room ||
      !room.isActive ||
      !storage.hasRoomMember(roomId, deviceId) ||
      !storage.hasRoomMember(roomId, targetDeviceId)
    ) {
      return;
    }

    io.to(`user:${targetDeviceId}`).emit("webrtc:ice-candidate", {
      roomId,
      fromDeviceId: deviceId,
      candidate,
    });
  });

  socket.on("disconnect", () => {
    const uid = socketToUser.get(socket.id);
    socketToUser.delete(socket.id);

    if (uid) {
      removeUserSocket(uid, socket.id);
      touchUser(uid);
    }
  });
});

setInterval(() => {
  storage.cleanupInvites(Date.now());
}, 60 * 1000);

server.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
  console.log(`Database path: ${storage.dbPath}`);
  console.log(`ICE servers configured: ${rtcIceServers.length}`);
});



