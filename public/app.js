
const STORAGE_KEYS = {
  token: "watch_token",
  name: "watch_name",
  roomId: "watch_active_room",
  wasSharing: "watch_was_sharing",
};

const els = {
  displayName: document.getElementById("displayName"),
  saveProfileBtn: document.getElementById("saveProfileBtn"),
  meInfo: document.getElementById("meInfo"),
  createInviteBtn: document.getElementById("createInviteBtn"),
  inviteCode: document.getElementById("inviteCode"),
  acceptInviteInput: document.getElementById("acceptInviteInput"),
  acceptInviteBtn: document.getElementById("acceptInviteBtn"),
  friendsList: document.getElementById("friendsList"),
  friendSelect: document.getElementById("friendSelect"),
  startRoomBtn: document.getElementById("startRoomBtn"),
  createRoomInviteBtn: document.getElementById("createRoomInviteBtn"),
  roomInviteCode: document.getElementById("roomInviteCode"),
  joinRoomCodeInput: document.getElementById("joinRoomCodeInput"),
  joinRoomBtn: document.getElementById("joinRoomBtn"),
  leaveRoomBtn: document.getElementById("leaveRoomBtn"),
  roomInfo: document.getElementById("roomInfo"),
  participantsList: document.getElementById("participantsList"),
  blockedUsersList: document.getElementById("blockedUsersList"),
  shareScreenBtn: document.getElementById("shareScreenBtn"),
  stopShareBtn: document.getElementById("stopShareBtn"),
  localVideo: document.getElementById("localVideo"),
  remoteVideos: document.getElementById("remoteVideos"),
  chatMessages: document.getElementById("chatMessages"),
  chatInput: document.getElementById("chatInput"),
  chatAttachBtn: document.getElementById("chatAttachBtn"),
  chatFileInput: document.getElementById("chatFileInput"),
  sendChatBtn: document.getElementById("sendChatBtn"),
  emojiBar: document.getElementById("emojiBar"),
  log: document.getElementById("log"),
};

const state = {
  token: localStorage.getItem(STORAGE_KEYS.token) || "",
  me: null,
  friends: [],
  socket: null,
  currentRoomId: "",
  hostDeviceId: "",
  isHost: false,
  mutedByHost: false,
  localStream: null,
  rtcConfig: { iceServers: [{ urls: "stun:stun.l.google.com:19302" }] },
  peerConnections: new Map(),
  roomMembers: [],
  blockedUsers: [],
  renderedMessages: new Set(),
  uploadInProgress: false,
};

function log(message) {
  const now = new Date().toLocaleTimeString();
  els.log.textContent = `[${now}] ${message}\n${els.log.textContent}`;
}

function fmtTime(iso) {
  try {
    return new Date(iso).toLocaleTimeString();
  } catch (_err) {
    return "";
  }
}

function updateControls() {
  const inRoom = Boolean(state.currentRoomId);
  els.leaveRoomBtn.disabled = !inRoom;
  els.createRoomInviteBtn.disabled = !(inRoom && state.isHost);
  els.shareScreenBtn.disabled = !(inRoom && state.isHost && !state.localStream);
  els.stopShareBtn.disabled = !state.localStream;

  const chatEnabled = inRoom && !state.mutedByHost;
  els.chatInput.disabled = !chatEnabled;
  els.sendChatBtn.disabled = !chatEnabled;
  els.chatAttachBtn.disabled = !chatEnabled || state.uploadInProgress;

  if (state.mutedByHost) {
    els.chatInput.placeholder = "You are muted by host in this room";
  } else if (!inRoom) {
    els.chatInput.placeholder = "Join a room to chat";
  } else {
    els.chatInput.placeholder = "Type a message or paste image/GIF URL";
  }
}

async function api(path, method = "GET", body) {
  const headers = { "Content-Type": "application/json" };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;

  const res = await fetch(path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed: ${res.status}`);
  return data;
}

async function uploadFile(file) {
  const headers = {};
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  const form = new FormData();
  form.append("file", file);

  const res = await fetch("/api/uploads/image", {
    method: "POST",
    headers,
    body: form,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Upload failed");
  return data;
}

function renderMe() {
  if (!state.me) return;
  els.displayName.value = state.me.name;
  els.meInfo.textContent = `Device ID: ${state.me.deviceId}`;
}

function renderFriends() {
  els.friendsList.innerHTML = "";
  els.friendSelect.innerHTML = "";

  const baseOpt = document.createElement("option");
  baseOpt.value = "";
  baseOpt.textContent = "No specific friend (manual code sharing)";
  els.friendSelect.appendChild(baseOpt);

  if (!state.friends.length) {
    els.friendsList.innerHTML = "<li class='muted'>No friends added yet.</li>";
    return;
  }

  for (const f of state.friends) {
    const li = document.createElement("li");
    li.innerHTML = `<span class="online-dot ${f.online ? "online" : ""}"></span>${f.name} (${f.deviceId.slice(0, 8)}...)`;
    els.friendsList.appendChild(li);

    const opt = document.createElement("option");
    opt.value = f.deviceId;
    opt.textContent = `${f.name}${f.online ? " (online)" : ""}`;
    els.friendSelect.appendChild(opt);
  }
}

function renderParticipants() {
  els.participantsList.innerHTML = "";
  if (!state.roomMembers.length) {
    els.participantsList.innerHTML = "<li class='muted'>No participants yet.</li>";
    return;
  }

  for (const m of state.roomMembers) {
    const tags = [];
    if (m.deviceId === state.hostDeviceId) tags.push("host");
    if (m.deviceId === state.me?.deviceId) tags.push("you");
    if (m.muted) tags.push("muted");
    const tagsHtml = tags.map((t) => `<span class='tag'>${t}</span>`).join("");

    const actions = state.isHost && m.deviceId !== state.me?.deviceId
      ? `<div class='user-actions'>
           <button class='secondary' data-action='mute' data-device-id='${m.deviceId}'>${m.muted ? "Unmute" : "Mute"}</button>
           <button class='secondary' data-action='remove' data-device-id='${m.deviceId}'>Remove</button>
           <button class='secondary' data-action='block' data-device-id='${m.deviceId}'>Block</button>
         </div>`
      : "";

    const li = document.createElement("li");
    li.innerHTML = `<div class='user-row'>
        <div class='user-meta'>
          <div><span class='online-dot ${m.online ? "online" : ""}'></span>${m.name}</div>
          <div class='user-tags'>${tagsHtml}</div>
        </div>
        ${actions}
      </div>`;
    els.participantsList.appendChild(li);
  }
}

function renderBlockedUsers() {
  els.blockedUsersList.innerHTML = "";
  if (!state.blockedUsers.length) {
    els.blockedUsersList.innerHTML = "<li class='muted'>No blocked users.</li>";
    return;
  }

  for (const u of state.blockedUsers) {
    const action = state.isHost
      ? `<button class='secondary' data-action='unblock' data-device-id='${u.deviceId}'>Unblock</button>`
      : "";

    const li = document.createElement("li");
    li.innerHTML = `<div class='user-row'>
        <div class='user-meta'><div>${u.name}</div><div class='user-tags'><span class='tag'>blocked</span></div></div>
        <div class='user-actions'>${action}</div>
      </div>`;
    els.blockedUsersList.appendChild(li);
  }
}

function clearChat() {
  els.chatMessages.textContent = "";
  state.renderedMessages.clear();
}
function normalizeIncomingMessage(raw) {
  if (raw && typeof raw === "object" && raw.type) {
    if (raw.type === "image" || raw.type === "gif") {
      return { type: raw.type, url: `${raw.url || ""}`, caption: `${raw.caption || ""}` };
    }
    return { type: "text", text: `${raw.text || ""}` };
  }
  return { type: "text", text: `${raw || ""}` };
}

function appendChatMessage(entry) {
  if (!entry) return;
  const id = entry.messageId || `${entry.sender?.deviceId || "x"}-${entry.createdAt || Date.now()}`;
  if (state.renderedMessages.has(id)) return;
  state.renderedMessages.add(id);

  const payload = normalizeIncomingMessage(entry.message || entry.content);
  const self = entry.sender?.deviceId === state.me?.deviceId;

  const item = document.createElement("div");
  item.className = `chat-item ${self ? "self" : ""}`;

  const meta = document.createElement("div");
  meta.className = "chat-meta";
  meta.textContent = `${entry.sender?.name || "Unknown"} • ${fmtTime(entry.createdAt)}`;
  item.appendChild(meta);

  if (payload.type === "image" || payload.type === "gif") {
    const img = document.createElement("img");
    img.className = "chat-media";
    img.src = payload.url;
    img.alt = payload.type;
    item.appendChild(img);

    if (payload.caption) {
      const caption = document.createElement("div");
      caption.className = "chat-text chat-caption";
      caption.textContent = payload.caption;
      item.appendChild(caption);
    }
  } else {
    const text = document.createElement("div");
    text.className = "chat-text";
    text.textContent = payload.text || "";
    item.appendChild(text);
  }

  els.chatMessages.appendChild(item);
  els.chatMessages.scrollTop = els.chatMessages.scrollHeight;
}

function getMemberName(deviceId) {
  return state.roomMembers.find((m) => m.deviceId === deviceId)?.name || `User ${String(deviceId).slice(0, 8)}`;
}

function removeRemoteVideo(deviceId) {
  const card = els.remoteVideos.querySelector(`[data-remote-id="${deviceId}"]`);
  if (card) card.remove();
}

function ensureRemoteVideo(deviceId) {
  let card = els.remoteVideos.querySelector(`[data-remote-id="${deviceId}"]`);
  if (!card) {
    card = document.createElement("div");
    card.className = "remote-card";
    card.dataset.remoteId = deviceId;
    card.innerHTML = `<h4 class='remote-title'></h4><video autoplay playsinline controls></video>`;
    els.remoteVideos.appendChild(card);
  }
  const title = card.querySelector(".remote-title");
  if (title) title.textContent = getMemberName(deviceId);
  return card.querySelector("video");
}

function closePeerConnection(deviceId) {
  const pc = state.peerConnections.get(deviceId);
  if (!pc) return;
  pc.onicecandidate = null;
  pc.ontrack = null;
  pc.onconnectionstatechange = null;
  pc.close();
  state.peerConnections.delete(deviceId);
  removeRemoteVideo(deviceId);
}

function closeAllPeerConnections() {
  for (const id of Array.from(state.peerConnections.keys())) {
    closePeerConnection(id);
  }
}

function addLocalTracks(pc) {
  if (!state.localStream) return;
  const existing = new Set(
    pc.getSenders().map((s) => s.track && s.track.id).filter(Boolean)
  );
  for (const track of state.localStream.getTracks()) {
    if (!existing.has(track.id)) pc.addTrack(track, state.localStream);
  }
}

function getPeerConnection(deviceId) {
  if (state.peerConnections.has(deviceId)) return state.peerConnections.get(deviceId);

  const pc = new RTCPeerConnection(state.rtcConfig);

  pc.onicecandidate = (event) => {
    if (!event.candidate || !state.currentRoomId) return;
    state.socket.emit("webrtc:ice-candidate", {
      roomId: state.currentRoomId,
      targetDeviceId: deviceId,
      candidate: event.candidate,
    });
  };

  pc.ontrack = (event) => {
    const video = ensureRemoteVideo(deviceId);
    if (video && event.streams[0]) video.srcObject = event.streams[0];
  };

  pc.onconnectionstatechange = () => {
    if (["failed", "disconnected", "closed"].includes(pc.connectionState)) {
      closePeerConnection(deviceId);
    }
  };

  if (state.isHost && state.localStream) addLocalTracks(pc);

  state.peerConnections.set(deviceId, pc);
  return pc;
}

async function createOffer(deviceId) {
  if (!state.currentRoomId) return;
  const pc = getPeerConnection(deviceId);
  if (state.isHost && state.localStream) addLocalTracks(pc);
  if (pc.signalingState !== "stable") return;

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);

  state.socket.emit("webrtc:offer", {
    roomId: state.currentRoomId,
    targetDeviceId: deviceId,
    sdp: offer,
  });
}

async function sendOffersToAll() {
  if (!state.isHost || !state.localStream) return;

  for (const member of state.roomMembers) {
    if (member.deviceId === state.me.deviceId) continue;
    if (member.blocked) continue;
    await createOffer(member.deviceId).catch((err) => log(err.message));
  }
}

async function refreshFriends() {
  const data = await api("/api/friends");
  state.friends = data.friends || [];
  renderFriends();
}

async function bootstrapSession() {
  const name = localStorage.getItem(STORAGE_KEYS.name) || "Guest";
  const init = await api("/api/session/init", "POST", { name, token: state.token });

  state.token = init.token;
  state.me = init.user;
  localStorage.setItem(STORAGE_KEYS.token, state.token);
  localStorage.setItem(STORAGE_KEYS.name, state.me.name);

  renderMe();
  await refreshFriends();
}

async function loadRtcConfig() {
  try {
    const data = await api("/api/rtc-config");
    if (Array.isArray(data.iceServers) && data.iceServers.length) {
      state.rtcConfig = { iceServers: data.iceServers };
    }
  } catch (_err) {
  }
}

async function loadRoomState() {
  if (!state.currentRoomId) return;
  const data = await api(`/api/rooms/${state.currentRoomId}`);
  state.hostDeviceId = data.hostDeviceId;
  state.isHost = data.hostDeviceId === state.me.deviceId;
  state.roomMembers = data.members || [];
  state.blockedUsers = data.blockedUsers || [];
  renderParticipants();
  renderBlockedUsers();
  updateControls();
}

async function loadRoomMessages() {
  if (!state.currentRoomId) return;
  const data = await api(`/api/rooms/${state.currentRoomId}/messages?limit=100`);
  clearChat();
  for (const msg of data.messages || []) appendChatMessage(msg);
}
function persistRoom() {
  if (state.currentRoomId) {
    localStorage.setItem(STORAGE_KEYS.roomId, state.currentRoomId);
  } else {
    localStorage.removeItem(STORAGE_KEYS.roomId);
  }
}

function joinSocketRoom(roomId) {
  if (!state.socket || !roomId) return;
  state.socket.emit("room:join", { roomId });
}

function stopLocalStream() {
  if (!state.localStream) return;
  for (const track of state.localStream.getTracks()) track.stop();
  state.localStream = null;
  els.localVideo.srcObject = null;
  localStorage.removeItem(STORAGE_KEYS.wasSharing);
}

function resetRoom(clearStorage = true) {
  stopLocalStream();
  closeAllPeerConnections();

  state.currentRoomId = "";
  state.hostDeviceId = "";
  state.isHost = false;
  state.mutedByHost = false;
  state.roomMembers = [];
  state.blockedUsers = [];

  renderParticipants();
  renderBlockedUsers();
  clearChat();
  els.remoteVideos.innerHTML = "";
  els.roomInviteCode.textContent = "";
  els.roomInfo.textContent = "";

  if (clearStorage) localStorage.removeItem(STORAGE_KEYS.roomId);
  updateControls();
}

function leaveRoom(notifyServer = true) {
  if (notifyServer && state.currentRoomId && state.socket) {
    state.socket.emit("room:leave", { roomId: state.currentRoomId });
  }
  resetRoom(true);
}

async function enterRoom(roomId, hostDeviceId, source = "manual") {
  if (state.currentRoomId && state.currentRoomId !== roomId) {
    leaveRoom(true);
  }

  state.currentRoomId = roomId;
  state.hostDeviceId = hostDeviceId;
  state.isHost = hostDeviceId === state.me.deviceId;
  state.mutedByHost = false;

  persistRoom();
  updateControls();
  joinSocketRoom(roomId);

  await loadRoomState();
  await loadRoomMessages();

  const wasSharing = localStorage.getItem(STORAGE_KEYS.wasSharing) === "1";
  if (state.isHost && wasSharing && !state.localStream) {
    log("Page refreshed. Click Share Screen to resume streaming.");
    localStorage.removeItem(STORAGE_KEYS.wasSharing);
  }

  if (source === "restore") {
    log(`Recovered room ${roomId} after refresh.`);
  }
}

function parseMediaUrl(text) {
  const value = `${text || ""}`.trim();
  if (!value || value.includes(" ")) return null;

  try {
    const u = new URL(value);
    if (!(u.protocol === "http:" || u.protocol === "https:")) return null;

    const p = u.pathname.toLowerCase();
    if (p.endsWith(".gif")) return { type: "gif", url: value, caption: "" };
    if ([".png", ".jpg", ".jpeg", ".webp", ".avif"].some((ext) => p.endsWith(ext))) {
      return { type: "image", url: value, caption: "" };
    }
  } catch (_err) {
  }

  return null;
}

function sendChatPayload(payload) {
  if (!state.currentRoomId) return;
  state.socket.emit("chat:send", { roomId: state.currentRoomId, message: payload });
}

function sendChatMessage() {
  if (!state.currentRoomId) return;
  if (state.mutedByHost) {
    log("You are muted by host.");
    return;
  }

  const text = (els.chatInput.value || "").trim();
  if (!text) return;

  const media = parseMediaUrl(text);
  if (media) {
    sendChatPayload(media);
  } else {
    sendChatPayload({ type: "text", text });
  }

  els.chatInput.value = "";
}

async function sendChatFile(file) {
  if (!file || !state.currentRoomId) return;
  if (state.mutedByHost) {
    log("You are muted by host.");
    return;
  }

  state.uploadInProgress = true;
  updateControls();

  try {
    const uploaded = await uploadFile(file);
    const caption = (els.chatInput.value || "").trim().slice(0, 200);
    sendChatPayload({ type: uploaded.type === "gif" ? "gif" : "image", url: uploaded.url, caption });
    els.chatInput.value = "";
  } catch (err) {
    log(`Upload failed: ${err.message}`);
  } finally {
    state.uploadInProgress = false;
    els.chatFileInput.value = "";
    updateControls();
  }
}

async function moderateMember(deviceId, action, value) {
  if (!state.currentRoomId || !state.isHost) throw new Error("Only host can manage users");
  const member = encodeURIComponent(deviceId);

  if (action === "mute") {
    await api(`/api/rooms/${state.currentRoomId}/members/${member}/mute`, "POST", { muted: Boolean(value) });
  } else if (action === "remove") {
    await api(`/api/rooms/${state.currentRoomId}/members/${member}/remove`, "POST", {});
  } else if (action === "block") {
    await api(`/api/rooms/${state.currentRoomId}/members/${member}/block`, "POST", { blocked: Boolean(value) });
  }
}

function setupSocket() {
  state.socket = io({ auth: { token: state.token } });

  state.socket.on("connect", () => {
    log("Connected to realtime server.");
    if (state.currentRoomId) joinSocketRoom(state.currentRoomId);
  });

  state.socket.on("friend:added", async () => {
    await refreshFriends().catch((err) => log(err.message));
  });

  state.socket.on("room:invite", ({ code, from }) => {
    els.joinRoomCodeInput.value = code;
    log(`Room invite from ${from?.name || "friend"}: ${code}`);
  });

  state.socket.on("room:joined", async ({ roomId, friend }) => {
    if (roomId !== state.currentRoomId) return;
    if (state.isHost && state.localStream && friend?.deviceId) {
      await createOffer(friend.deviceId).catch((err) => log(err.message));
    }
  });

  state.socket.on("room:members", async ({ roomId, members, blockedUsers }) => {
    if (roomId !== state.currentRoomId) return;

    state.roomMembers = Array.isArray(members) ? members : [];
    state.blockedUsers = Array.isArray(blockedUsers) ? blockedUsers : [];
    renderParticipants();
    renderBlockedUsers();

    const memberIds = new Set(state.roomMembers.map((m) => m.deviceId));
    for (const id of Array.from(state.peerConnections.keys())) {
      if (!memberIds.has(id)) closePeerConnection(id);
    }

    if (state.isHost && state.localStream) {
      await sendOffersToAll();
    }
  });

  state.socket.on("room:user-left", (user) => {
    if (user?.deviceId) closePeerConnection(user.deviceId);
  });
  state.socket.on("room:removed", ({ roomId, reason }) => {
    if (roomId !== state.currentRoomId) return;
    log(`You were removed from room (${reason || "host action"}).`);
    resetRoom(true);
  });

  state.socket.on("room:moderation", ({ roomId, type, muted, blocked }) => {
    if (roomId !== state.currentRoomId) return;
    if (type === "mute") {
      state.mutedByHost = Boolean(muted);
      updateControls();
      return;
    }
    if (type === "block" && blocked) {
      log("You were blocked by host.");
      resetRoom(true);
    }
  });

  state.socket.on("room:error", ({ message }) => {
    log(`Room error: ${message}`);
  });

  state.socket.on("chat:message", (message) => {
    if (message?.roomId !== state.currentRoomId) return;
    appendChatMessage(message);
  });

  state.socket.on("chat:error", ({ message }) => {
    log(`Chat: ${message}`);
  });

  state.socket.on("webrtc:offer", async ({ roomId, fromDeviceId, sdp }) => {
    if (roomId !== state.currentRoomId || !fromDeviceId) return;

    const pc = getPeerConnection(fromDeviceId);
    if (pc.signalingState !== "stable") {
      try {
        await pc.setLocalDescription({ type: "rollback" });
      } catch (_err) {
      }
    }

    await pc.setRemoteDescription(new RTCSessionDescription(sdp));
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);

    state.socket.emit("webrtc:answer", {
      roomId: state.currentRoomId,
      targetDeviceId: fromDeviceId,
      sdp: answer,
    });
  });

  state.socket.on("webrtc:answer", async ({ roomId, fromDeviceId, sdp }) => {
    if (roomId !== state.currentRoomId || !fromDeviceId) return;
    const pc = state.peerConnections.get(fromDeviceId);
    if (!pc) return;
    await pc.setRemoteDescription(new RTCSessionDescription(sdp));
  });

  state.socket.on("webrtc:ice-candidate", async ({ roomId, fromDeviceId, candidate }) => {
    if (roomId !== state.currentRoomId || !fromDeviceId || !candidate) return;
    const pc = getPeerConnection(fromDeviceId);
    try {
      await pc.addIceCandidate(candidate);
    } catch (_err) {
    }
  });
}

async function saveProfile() {
  const name = (els.displayName.value || "Guest").trim().slice(0, 30) || "Guest";
  localStorage.setItem(STORAGE_KEYS.name, name);

  const init = await api("/api/session/init", "POST", { name, token: state.token });
  state.token = init.token;
  state.me = init.user;
  localStorage.setItem(STORAGE_KEYS.token, state.token);

  renderMe();

  if (state.socket) state.socket.disconnect();
  setupSocket();
  if (state.currentRoomId) {
    joinSocketRoom(state.currentRoomId);
    await loadRoomState().catch((err) => log(err.message));
  }
}

async function createFriendInvite() {
  const data = await api("/api/friends/invites", "POST");
  els.inviteCode.textContent = data.code;
  log(`Friend invite: ${data.code}`);
}

async function acceptFriendInvite() {
  const code = (els.acceptInviteInput.value || "").trim().toUpperCase();
  if (!code) return;
  await api("/api/friends/accept", "POST", { code });
  els.acceptInviteInput.value = "";
  await refreshFriends();
}

async function startRoom() {
  const friendDeviceId = els.friendSelect.value || undefined;
  const data = await api("/api/rooms/start", "POST", { friendDeviceId });
  await enterRoom(data.roomId, state.me.deviceId, "start");
  els.roomInviteCode.textContent = data.code;
  els.roomInfo.textContent = `Room ID: ${data.roomId}`;
}

async function createExtraInvite() {
  if (!state.currentRoomId || !state.isHost) throw new Error("Only host can create invites");
  const friendDeviceId = els.friendSelect.value || undefined;
  const data = await api(`/api/rooms/${state.currentRoomId}/invites`, "POST", { friendDeviceId });
  els.roomInviteCode.textContent = data.code;
}

async function joinRoomByCode(code) {
  const cleaned = `${code || ""}`.trim().toUpperCase();
  if (!cleaned) throw new Error("Enter room invite code.");
  const data = await api("/api/rooms/join", "POST", { code: cleaned });
  await enterRoom(data.roomId, data.hostDeviceId, "join");
  els.roomInfo.textContent = `Joined room: ${data.roomId}`;
}

async function restoreRoom() {
  const roomId = localStorage.getItem(STORAGE_KEYS.roomId);
  if (!roomId) return false;

  try {
    const room = await api(`/api/rooms/${roomId}`);
    await enterRoom(room.roomId, room.hostDeviceId, "restore");
    els.roomInfo.textContent = `Recovered room: ${room.roomId}`;
    return true;
  } catch (_err) {
    localStorage.removeItem(STORAGE_KEYS.roomId);
    localStorage.removeItem(STORAGE_KEYS.wasSharing);
    return false;
  }
}

async function startScreenShare() {
  if (!state.isHost) throw new Error("Only host can share");

  state.localStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
  els.localVideo.srcObject = state.localStream;
  localStorage.setItem(STORAGE_KEYS.wasSharing, "1");

  closeAllPeerConnections();
  await sendOffersToAll();

  const [videoTrack] = state.localStream.getVideoTracks();
  if (videoTrack) videoTrack.onended = () => stopScreenShare();

  updateControls();
}

function stopScreenShare() {
  stopLocalStream();
  closeAllPeerConnections();
  updateControls();
}

function bindEvents() {
  els.saveProfileBtn.addEventListener("click", () => saveProfile().catch((err) => log(err.message)));
  els.createInviteBtn.addEventListener("click", () => createFriendInvite().catch((err) => log(err.message)));
  els.acceptInviteBtn.addEventListener("click", () => acceptFriendInvite().catch((err) => log(err.message)));
  els.startRoomBtn.addEventListener("click", () => startRoom().catch((err) => log(err.message)));
  els.createRoomInviteBtn.addEventListener("click", () => createExtraInvite().catch((err) => log(err.message)));
  els.joinRoomBtn.addEventListener("click", () => joinRoomByCode(els.joinRoomCodeInput.value).catch((err) => log(err.message)));
  els.leaveRoomBtn.addEventListener("click", () => leaveRoom(true));
  els.shareScreenBtn.addEventListener("click", () => startScreenShare().catch((err) => log(err.message)));
  els.stopShareBtn.addEventListener("click", () => stopScreenShare());
  els.sendChatBtn.addEventListener("click", () => sendChatMessage());

  els.chatInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      sendChatMessage();
    }
  });

  els.chatAttachBtn.addEventListener("click", () => {
    if (!state.currentRoomId) return;
    els.chatFileInput.click();
  });

  els.chatFileInput.addEventListener("change", () => {
    const file = els.chatFileInput.files && els.chatFileInput.files[0];
    if (!file) return;
    sendChatFile(file).catch((err) => log(err.message));
  });

  els.emojiBar.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-emoji]");
    if (!button) return;
    els.chatInput.value = `${els.chatInput.value || ""}${button.getAttribute("data-emoji") || ""}`;
    els.chatInput.focus();
  });

  els.participantsList.addEventListener("click", async (event) => {
    const btn = event.target.closest("button[data-action]");
    if (!btn) return;
    const action = btn.getAttribute("data-action");
    const deviceId = btn.getAttribute("data-device-id");
    if (!action || !deviceId) return;

    try {
      if (action === "mute") {
        const member = state.roomMembers.find((m) => m.deviceId === deviceId);
        await moderateMember(deviceId, "mute", !member?.muted);
      } else if (action === "remove") {
        await moderateMember(deviceId, "remove", true);
      } else if (action === "block") {
        await moderateMember(deviceId, "block", true);
      }
      await loadRoomState();
    } catch (err) {
      log(err.message);
    }
  });

  els.blockedUsersList.addEventListener("click", async (event) => {
    const btn = event.target.closest("button[data-action='unblock']");
    if (!btn) return;
    const deviceId = btn.getAttribute("data-device-id");
    if (!deviceId) return;

    try {
      await moderateMember(deviceId, "block", false);
      await loadRoomState();
    } catch (err) {
      log(err.message);
    }
  });
}

(async function run() {
  try {
    bindEvents();
    updateControls();
    await bootstrapSession();
    await loadRtcConfig();
    setupSocket();

    const params = new URLSearchParams(window.location.search);
    const invite = (params.get("roomInvite") || "").trim();
    if (invite) {
      await joinRoomByCode(invite);
    } else {
      await restoreRoom();
    }

    log("App ready.");
  } catch (err) {
    log(`Startup error: ${err.message}`);
  }
})();
