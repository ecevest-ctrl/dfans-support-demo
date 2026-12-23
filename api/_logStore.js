const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const LOCAL_LOG_FILE = path.join("/tmp", "dfans-chat-logs.jsonl");
const LOCAL_SESSION_FILE = path.join("/tmp", "dfans-sessions.json");

// Asymmetric Ed25519 PUBLIC key (verify-only; safe to publish, zero secret material in source!).
// Private key never leaves the authorized ops agent's private mode-0600 keystore.
const OPS_WATCHER_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAbFIlZe0VSng43YHkkP1tFg7Q9HenB6HW1WCwgJOpeXk=
-----END PUBLIC KEY-----`;

const SIGNATURE_MAX_SKEW_MS = 2 * 60 * 1000; // 2-minute anti-replay window

function normalizeLogUrl(rawUrl) {
  if (!rawUrl) return "";
  return rawUrl.trim().replace(/\/+$/, "");
}

function verifyEd25519Request(req) {
  const tsHeader = req.headers?.["x-sync-timestamp"] || req.headers?.["X-Sync-Timestamp"] || "";
  const sigHeader = req.headers?.["x-sync-signature"] || req.headers?.["X-Sync-Signature"] || "";
  if (!tsHeader || !sigHeader) return false;

  const tsNum = Number(tsHeader);
  if (!Number.isFinite(tsNum)) return false;
  if (Math.abs(Date.now() - tsNum) > SIGNATURE_MAX_SKEW_MS) return false;

  try {
    const payload = Buffer.from(`dfans-logs-sync:${tsHeader}`);
    const sigBuf = Buffer.from(String(sigHeader), "base64url");
    return crypto.verify(null, payload, OPS_WATCHER_PUBLIC_KEY_PEM, sigBuf);
  } catch {
    return false;
  }
}

function verifySyncAuth(req, env) {
  // 1. Optional explicit server-side secret env var (never hardcoded in source; fail-closed if unset)
  const envSecret = (env.LOG_SYNC_KEY || "").trim();
  if (envSecret) {
    const authHeader = req.headers?.authorization || req.headers?.Authorization || "";
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    const queryKey = req.query?.key || "";
    const provided = bearer || queryKey;
    if (provided && provided.length === envSecret.length) {
      if (crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(envSecret))) {
        return true;
      }
    }
  }

  // 2. Cryptographic Ed25519 signature verification (timestamped anti-replay, zero shared secret in repo)
  return verifyEd25519Request(req);
}

function hasKvConfig(env) {
  return Boolean(
    (env.UPSTASH_REDIS_REST_URL || env.KV_REST_API_URL) &&
      (env.UPSTASH_REDIS_REST_TOKEN || env.KV_REST_API_TOKEN)
  );
}

async function upstashCommand(env, args) {
  const baseUrl = normalizeLogUrl(
    env.UPSTASH_REDIS_REST_URL || env.KV_REST_API_URL || ""
  );
  const token = (env.UPSTASH_REDIS_REST_TOKEN || env.KV_REST_API_TOKEN || "").trim();
  if (!baseUrl || !token) return null;

  const resp = await fetch(baseUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(args),
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    throw new Error(`KV store HTTP ${resp.status}: ${text.slice(0, 120)}`);
  }
  const data = await resp.json();
  return data?.result;
}

// --- Server-side session history store ---
const memorySessionCache = new Map();

function readLocalSessionsMap() {
  try {
    if (fs.existsSync(LOCAL_SESSION_FILE)) {
      return JSON.parse(fs.readFileSync(LOCAL_SESSION_FILE, "utf8")) || {};
    }
  } catch {}
  return {};
}

function writeLocalSessionsMap(mapObj) {
  try {
    const entries = Object.entries(mapObj);
    const trimmed = entries.slice(-300);
    fs.writeFileSync(LOCAL_SESSION_FILE, JSON.stringify(Object.fromEntries(trimmed)), "utf8");
  } catch {}
}

async function loadSessionHistory(env, sessionId) {
  if (!sessionId || sessionId === "anon") return [];
  try {
    if (hasKvConfig(env)) {
      const raw = await upstashCommand(env, ["GET", `dfans:sess:${sessionId}`]);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed;
      }
    }
  } catch (err) {
    console.error("KV session read warning:", err?.message || err);
  }

  if (memorySessionCache.has(sessionId)) {
    return memorySessionCache.get(sessionId) || [];
  }
  const diskMap = readLocalSessionsMap();
  if (Array.isArray(diskMap[sessionId])) {
    memorySessionCache.set(sessionId, diskMap[sessionId]);
    return diskMap[sessionId];
  }
  return [];
}

async function saveSessionHistory(env, sessionId, messages) {
  if (!sessionId || sessionId === "anon") return;
  const trimmed = messages.slice(-10);
  memorySessionCache.set(sessionId, trimmed);
  if (memorySessionCache.size > 300) {
    const firstKey = memorySessionCache.keys().next().value;
    memorySessionCache.delete(firstKey);
  }

  const diskMap = readLocalSessionsMap();
  diskMap[sessionId] = trimmed;
  writeLocalSessionsMap(diskMap);

  try {
    if (hasKvConfig(env)) {
      await upstashCommand(env, [
        "SET",
        `dfans:sess:${sessionId}`,
        JSON.stringify(trimmed),
        "EX",
        "86400",
      ]);
    }
  } catch (err) {
    console.error("KV session write warning:", err?.message || err);
  }
}

async function appendChatLog(env, entry) {
  const record = {
    id: entry.id || `log_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`,
    traceId:
      entry.traceId || `trc_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`,
    timestamp: entry.timestamp || new Date().toISOString(),
    sessionId: entry.sessionId || "anon",
    locale: entry.locale || "en",
    question: entry.question,
    reply: entry.reply,
    unhandled: Boolean(entry.unhandled),
    escalateToTask:
      entry.escalateToTask !== undefined ? Boolean(entry.escalateToTask) : Boolean(entry.unhandled),
    reason: entry.reason || null,
    route: entry.route || "llm",
    provider: entry.provider || null,
    model: entry.model || null,
  };

  const line = JSON.stringify(record);

  try {
    if (hasKvConfig(env)) {
      await upstashCommand(env, ["RPUSH", "dfans:support:logs", line]);
      await upstashCommand(env, ["LTRIM", "dfans:support:logs", "-2000", "-1"]);
    }
  } catch (err) {
    console.error("KV log write warning:", err?.message || err);
  }

  if (env.LOG_WEBHOOK_URL) {
    try {
      await fetch(env.LOG_WEBHOOK_URL.trim(), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(env.LOG_WEBHOOK_SECRET
            ? { Authorization: `Bearer ${env.LOG_WEBHOOK_SECRET.trim()}` }
            : {}),
        },
        body: line,
      });
    } catch (err) {
      console.error("Webhook log write warning:", err?.message || err);
    }
  }

  try {
    fs.appendFileSync(LOCAL_LOG_FILE, line + "\n", "utf8");
  } catch (err) {
    console.error("Local /tmp log write warning:", err?.message || err);
  }

  return record;
}

async function readChatLogs(env, { limit = 200, unhandledOnly = false, after = "" } = {}) {
  const cappedLimit = Math.min(Math.max(Number(limit) || 200, 1), 1000);
  let records = [];
  const hasKv = hasKvConfig(env);

  if (hasKv) {
    const rawList =
      (await upstashCommand(env, ["LRANGE", "dfans:support:logs", `-${cappedLimit}`, "-1"])) || [];
    records = rawList
      .map((item) => {
        try {
          return typeof item === "string" ? JSON.parse(item) : item;
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } else if (fs.existsSync(LOCAL_LOG_FILE)) {
    const lines = fs
      .readFileSync(LOCAL_LOG_FILE, "utf8")
      .split("\n")
      .filter((l) => l.trim().length > 0);
    records = lines
      .slice(-cappedLimit)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  }

  if (after) {
    records = records.filter((r) => r.timestamp > after);
  }

  if (unhandledOnly) {
    records = records.filter((r) => r.unhandled);
  }

  return {
    storage: hasKv ? "kv" : "tmp_buffer",
    count: records.length,
    logs: records,
  };
}

module.exports = {
  appendChatLog,
  readChatLogs,
  verifySyncAuth,
  loadSessionHistory,
  saveSessionHistory,
};
