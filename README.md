# Watch Together (No Login)

A no-login watch-party app with private friend invites, multi-user streaming rooms, moderation controls, and rich group chat.

## New in this update

- Refresh recovery for room state:
  - If user refreshes accidentally, room membership and chat context restore automatically.
  - If host refreshes while sharing screen, browser security stops capture; host can resume with one click on **Share Screen**.
- Host moderation controls:
  - Mute user chat
  - Remove user from room
  - Block/unblock user from room
- Enhanced chat UI:
  - Modern bubble theme
  - Emoji quick buttons
  - Share image/GIF by upload
  - Paste image/GIF URL directly

## Features

- No username/password login required
- Signed anonymous device sessions (`JWT`)
- One-time expiring friend invites
- One-time expiring room invites
- Multi-user room membership
- Host screen share to participants (WebRTC)
- Room group chat with persistent history
- TURN/STUN configurable ICE servers
- SQLite persistence

## Setup

1. Install dependencies:

```bash
npm.cmd install --no-audit --no-fund
```

2. Copy env:

```bash
copy .env.example .env
```

3. Configure `.env`:

- `JWT_SECRET` strong random value
- `APP_ORIGIN` exact frontend origin
- `DB_PATH` sqlite file path
- `STUN_URLS`, optional TURN values

4. Run app:

```bash
npm.cmd start
```

5. Open:

- `http://localhost:3000`

## TURN example

```env
STUN_URLS=stun:stun.l.google.com:19302
TURN_URL=turn:turn.yourdomain.com:3478?transport=udp,turn:turn.yourdomain.com:3478?transport=tcp
TURN_USERNAME=watchuser
TURN_CREDENTIAL=strong-turn-password
```

## Chat media notes

- Upload types: `png`, `jpg/jpeg`, `webp`, `gif`, `avif`
- Max upload size: 7MB per file
- Uploaded files are served from `/uploads/...`

## Security notes

- Use HTTPS in production
- Restrict `APP_ORIGIN` to your real domain(s)
- Keep `JWT_SECRET` private and strong
- Deploy production TURN for reliable connectivity

## Persistence

Stored in SQLite:

- Users
- Friend relations
- Invites
- Rooms + members
- Room moderation state (mute/block)
- Room chat messages

