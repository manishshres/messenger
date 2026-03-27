/**
 * Brody iMessage bridge
 *
 * Full user-state flow
 * ────────────────────
 * NEW          phone not in DB (or previously deleted)
 *                → GET /users/phone/:phone returns 404
 *                → POST /users creates fresh account
 *                → forward message normally
 *
 * ACTIVE       is_active=true, is_banned=false, deleted_at=null
 *                → normal classify → respond → reply
 *
 * INACTIVE     is_active=false (sent STOP, then texted back)
 *                → backend auto-sets is_active=true
 *                → forward to normal flow, welcome them back
 *
 * STOP         user texts "stop"
 *                → backend sets stop_pending_at, asks to delete history
 *                → messenger sends the confirmation question
 *
 * STOP YES/NO  user responds within 1 hour of STOP
 *                → backend wipes/keeps history, sets is_active=false
 *                → messenger sends the farewell reply
 *
 * BANNED       is_banned=true
 *                → backend returns replies=[], category="banned"
 *                → messenger silently drops — no reply sent
 *
 * DELETED      deleted_at IS NOT NULL
 *                → GET /users/phone/:phone returns 404 (same as new)
 *                → POST /users creates a fresh account
 *                → stale UUID cache is cleared on 404 from POST /message
 */

const { IMessageSDK } = require("@photon-ai/imessage-kit");
const http = require("http");

const BRODY_API = process.env.BRODY_API_URL || "http://localhost:8000";
const OUTBOUND_PORT = parseInt(process.env.OUTBOUND_PORT || "3000", 10);

const sdk = new IMessageSDK({ debug: false });
// phone → UUID cache — avoids a DB lookup on every message
// Cleared on 404 from POST /message so stale entries self-heal
const userCache = new Map();

// ── API helpers ──────────────────────────────────────────────────────────────

async function apiGet(path) {
  const res = await fetch(`${BRODY_API}${path}`);
  return res;
}

async function apiPost(path, body) {
  const res = await fetch(`${BRODY_API}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return res;
}

// ── User resolution ──────────────────────────────────────────────────────────

/**
 * Returns the UUID for a phone number.
 * Creates a new user if the phone is unknown or was previously deleted.
 */
async function resolveUser(phone) {
  if (userCache.has(phone)) return userCache.get(phone);

  // try existing user first
  let res = await apiGet(`/users/phone/${encodeURIComponent(phone)}`);

  if (res.status === 404) {
    // new user or re-registration after deletion
    console.log(`[${phone}] new user — creating account`);
    res = await apiPost("/users", { phone });

    if (!res.ok) {
      const err = await res.text();
      throw new Error(`POST /users failed: ${res.status} ${err}`);
    }
  } else if (!res.ok) {
    const err = await res.text();
    throw new Error(`GET /users/phone failed: ${res.status} ${err}`);
  }

  const user = await res.json();
  userCache.set(phone, user.id);
  console.log(
    `[${phone}] resolved user_id=${user.id} type=${user.user_type} active=${user.is_active} banned=${user.is_banned}`,
  );
  return user.id;
}

// ── Message forwarding ───────────────────────────────────────────────────────

async function forwardToBrody(userId, text) {
  const res = await apiPost("/message", { user_id: userId, message: text });
  if (!res.ok) {
    const err = await res.text();
    const e = new Error(`POST /message failed: ${res.status} ${err}`);
    e.status = res.status;
    throw e;
  }
  return res.json();
}

// ── Reply dispatch ───────────────────────────────────────────────────────────

/**
 * Sends each reply as a separate iMessage.
 * Maps backend category to a log label for clarity.
 */
const CATEGORY_LABEL = {
  stop: "STOP-FLOW",
  banned: "BANNED",
  general: "GENERAL",
};

async function sendReplies(phone, replies, category) {
  const label = CATEGORY_LABEL[category] || category.toUpperCase();

  if (replies.length === 0) {
    console.log(`[${phone}] [${label}] no reply sent`);
    return;
  }

  console.log(`[${phone}] [${label}] sending ${replies.length} message(s)`);
  for (const reply of replies) {
    try {
      await sdk.send(phone, reply);
    } catch (err) {
      console.error(`[${phone}] send failed: ${err.message}`);
    }
  }
}

// ── Main handler ─────────────────────────────────────────────────────────────

async function handleMessage(msg) {
  if (msg.isFromMe) return;

  const phone = msg.sender;
  const text = (msg.text || "").trim();
  const ts = new Date().toISOString();

  console.log(`[${ts}] ← ${phone}: ${text}`);

  // ── Step 1: resolve user ──────────────────────────────────────────────────
  let userId;
  try {
    userId = await resolveUser(phone);
  } catch (err) {
    console.error(`[${phone}] user resolution failed: ${err.message}`);
    return;
  }

  // ── Step 2: forward to brody ──────────────────────────────────────────────
  let data;
  try {
    data = await forwardToBrody(userId, text);
  } catch (err) {
    if (err.status === 404) {
      // stale cache — user was deleted while the process was running
      console.warn(
        `[${phone}] stale UUID ${userId}, clearing cache and retrying`,
      );
      userCache.delete(phone);
      try {
        userId = await resolveUser(phone); // will create a fresh account
        data = await forwardToBrody(userId, text);
      } catch (retryErr) {
        console.error(`[${phone}] retry failed: ${retryErr.message}`);
        return;
      }
    } else {
      console.error(`[${phone}] brody API error: ${err.message}`);
      return;
    }
  }

  const { replies, category } = data;

  // ── Step 3: handle by state ───────────────────────────────────────────────

  if (category === "banned") {
    // user is banned — complete silence, do not send anything
    console.log(`[${phone}] [BANNED] silent drop`);
    return;
  }

  // All other categories (stop, general, goal_setting, emotional, …)
  // are forwarded as-is. The backend already handles:
  //   - STOP         → asks about history deletion
  //   - STOP YES     → wipes history, deactivates, farewell message
  //   - STOP NO      → keeps history, deactivates, farewell message
  //   - STOP expired → clears pending state, falls through to normal
  //   - INACTIVE     → auto-reactivates before responding
  await sendReplies(phone, replies, category);
}

// ── Outbound HTTP server ──────────────────────────────────────────────────────
// Accepts POST /outbound { phone, message } from the backend (runs on a
// different machine) and delivers the message via iMessage.

function startOutboundServer() {
  const server = http.createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/outbound") {
      res.writeHead(404).end();
      return;
    }

    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", async () => {
      let payload;
      try {
        payload = JSON.parse(body);
      } catch {
        res.writeHead(400).end(JSON.stringify({ error: "invalid JSON" }));
        return;
      }

      const { phone, message } = payload;
      if (!phone || !message) {
        res
          .writeHead(422)
          .end(JSON.stringify({ error: "phone and message required" }));
        return;
      }

      try {
        await sdk.send(phone, message);
        console.log(`[${phone}] [OUTBOUND] sent: ${message}`);
        res.writeHead(200).end(JSON.stringify({ ok: true }));
      } catch (err) {
        console.error(`[${phone}] [OUTBOUND] send failed: ${err.message}`);
        res.writeHead(500).end(JSON.stringify({ error: err.message }));
      }
    });
  });

  server.listen(OUTBOUND_PORT, () => {
    console.log(`outbound server listening on port ${OUTBOUND_PORT}`);
  });
}

// ── Boot ─────────────────────────────────────────────────────────────────────

async function main() {
  console.log(`brody messenger starting`);
  console.log(`api → ${BRODY_API}`);

  startOutboundServer();

  await sdk.startWatching({
    onDirectMessage: handleMessage,
    onError: (err) => console.error("sdk error:", err),
  });

  console.log("watching for iMessages...");

  process.on("SIGINT", async () => {
    console.log("\nshutting down...");
    sdk.stopWatching();
    await sdk.close();
    process.exit(0);
  });
}

main().catch((err) => {
  console.error("fatal:", err);
  process.exit(1);
});
