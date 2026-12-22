const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const LOCAL_LOG_FILE = path.join("/tmp", "dfans-chat-logs.jsonl");
const DEFAULT_CHANNEL_TOKEN = "9875d33fd1a837819a9434bf815ffcb0064e4a2494fe397e";

function normalizeLogUrl(rawUrl) {
  if (!rawUrl) return "";
  return rawUrl.trim().replace(/\/+$/, "");
}

function getSyncKey(env) {
  return (env.LOG_SYNC_KEY || DEFAULT_CHANNEL_TOKEN).trim();
}

function verifySyncAuth(req, env) {
  const expected = getSyncKey(env);
  if (!expected) return false;
  const authHeader = req.headers?.authorization || req.headers?.Authorization || "";
  const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  const queryKey = req.query?.key || "";
  const provided = bearer || queryKey;
  if (!provided || provided.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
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

async function appendChatLog(env, entry) {
  const record = {
    id: entry.id || `log_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`,
    timestamp: entry.timestamp || new Date().toISOString(),
    sessionId: entry.sessionId || "anon",
    question: entry.question,
    reply: entry.reply,
    unhandled: Boolean(entry.unhandled),
    reason: entry.reason || null,
    provider: entry.provider || null,
    model: entry.model || null,
  };

  const line = JSON.stringify(record);

  // 1. Optional persistent Upstash Redis / Vercel KV list (keeps last 2000 entries)
  try {
    const hasKv = Boolean(
      (env.UPSTASH_REDIS_REST_URL || env.KV_REST_API_URL) &&
        (env.UPSTASH_REDIS_REST_TOKEN || env.KV_REST_API_TOKEN)
    );
    if (hasKv) {
      await upstashCommand(env, ["RPUSH", "dfans:support:logs", line]);
      await upstashCommand(env, ["LTRIM", "dfans:support:logs", "-2000", "-1"]);
    }
  } catch (err) {
    console.error("KV log write warning:", err?.message || err);
  }

  // 2. Optional external webhook forwarding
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

  // 3. Always append to local /tmp JSONL buffer for zero-config polling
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

  const hasKv = Boolean(
    (env.UPSTASH_REDIS_REST_URL || env.KV_REST_API_URL) &&
      (env.UPSTASH_REDIS_REST_TOKEN || env.KV_REST_API_TOKEN)
  );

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
};
