const fs = require("fs");
const path = require("path");
const { appendChatLog, readChatLogs, verifySyncAuth } = require("./_logStore");

const DEFAULT_KB_RAW_URL =
  "https://raw.githubusercontent.com/ecevest-ctrl/dfans-support-demo/main/kb/system_prompt_en.md";

const STATUS_TAG_INSTRUCTION = `

## Internal Escalation Tag (System Processing — Never Mention to User)
At the very end of every reply, on a new final line, append EXACTLY ONE of these two tags:
- \`[[KB_COVERED]]\` — if the user's question was fully answered using Verified Knowledge above (including normal greetings or general platform questions covered by the KB).
- \`[[KB_ESCALATE]]\` — if the user asked an unhandled, unconfirmed, out-of-scope, non-English, refund, dispute, bug, account-specific, or edge-case question where you had to decline details, defer to the unreleased referral program, or hand off to support@dfans.ai.
Never explain or reference this tag; our backend strips it before showing your message to the user.`;

async function loadSystemPrompt(env) {
  if (env.SYSTEM_PROMPT_OVERRIDE) return env.SYSTEM_PROMPT_OVERRIDE;

  const candidates = [
    path.join(process.cwd(), "kb", "system_prompt_en.md"),
    path.join(__dirname, "..", "kb", "system_prompt_en.md"),
  ];

  for (const p of candidates) {
    if (fs.existsSync(p)) {
      return fs.readFileSync(p, "utf8");
    }
  }

  const rawUrl = env.KB_RAW_URL || DEFAULT_KB_RAW_URL;
  const resp = await fetch(rawUrl);
  if (!resp.ok) {
    throw new Error(`Failed to load knowledge base from ${rawUrl} (HTTP ${resp.status})`);
  }
  return await resp.text();
}

function parseReplyAndEscalation(rawReply, userQuestion) {
  let text = (rawReply || "").trim();
  let explicitTag = null;

  if (text.includes("[[KB_ESCALATE]]")) {
    explicitTag = "escalate";
  } else if (text.includes("[[KB_COVERED]]")) {
    explicitTag = "covered";
  }

  // Always strip internal tags from user-visible text
  text = text
    .replace(/\s*\[\[KB_ESCALATE\]\]\s*/g, "")
    .replace(/\s*\[\[KB_COVERED\]\]\s*/g, "")
    .trim();

  // Heuristic backup check in case model omitted the tag
  const lowerReply = text.toLowerCase();
  const heuristicHandoff =
    lowerReply.includes("support@dfans.ai") ||
    lowerReply.includes("only help in english") ||
    lowerReply.includes("referral program isn't") ||
    lowerReply.includes("referral program is not");

  const unhandled = explicitTag === "escalate" || (explicitTag === null && heuristicHandoff);

  let reason = null;
  if (unhandled) {
    if (lowerReply.includes("only help in english")) {
      reason = "non_english_or_untranslated_query";
    } else if (lowerReply.includes("refund")) {
      reason = "refund_or_dispute_inquiry";
    } else if (lowerReply.includes("referral")) {
      reason = "unreleased_feature_or_referral_inquiry";
    } else if (lowerReply.includes("support@dfans.ai")) {
      reason = "unconfirmed_or_account_specific_handoff";
    } else {
      reason = "unhandled_kb_gap";
    }
  }

  return { cleanReply: text, unhandled, reason };
}

function detectProvider(env, apiKey) {
  if (env.LLM_PROVIDER) return env.LLM_PROVIDER.trim().toLowerCase();

  if (apiKey.startsWith("sk-ant-")) return "anthropic";
  if (apiKey.startsWith("AIza")) return "gemini";
  if (apiKey.startsWith("sk-or-")) return "openrouter";

  if (env.ANTHROPIC_API_KEY) return "anthropic";
  if (env.GEMINI_API_KEY || env.GOOGLE_API_KEY) return "gemini";
  if (env.OPENROUTER_API_KEY) return "openrouter";
  if (env.DEEPSEEK_API_KEY) return "deepseek";

  return "openai";
}

function findRawApiKey(env) {
  const raw =
    env.OPENAI_API_KEY ||
    env.ANTHROPIC_API_KEY ||
    env.GEMINI_API_KEY ||
    env.GOOGLE_API_KEY ||
    env.OPENROUTER_API_KEY ||
    env.DEEPSEEK_API_KEY ||
    env.LLM_API_KEY ||
    env.API_KEY ||
    "";
  return raw.trim();
}

function defaultBaseUrlFor(provider) {
  if (provider === "openrouter") return "https://openrouter.ai/api/v1";
  if (provider === "deepseek") return "https://api.deepseek.com/v1";
  return "https://api.openai.com/v1";
}

function defaultModelFor(provider) {
  if (provider === "anthropic") return "claude-3-5-haiku-latest";
  if (provider === "gemini") return "gemini-3.8-flash";
  if (provider === "openrouter") return "openai/gpt-4o-mini";
  if (provider === "deepseek") return "deepseek-chat";
  return "gpt-4o-mini";
}

async function callOpenAICompatible({ apiKey, baseUrl, model, systemPrompt, messages }) {
  const cleanBase = (baseUrl || "https://api.openai.com/v1")
    .trim()
    .replace(/\/chat\/completions\/?$/, "")
    .replace(/\/+$/, "");
  const url = `${cleanBase}/chat/completions`;

  const resp = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: 0.55,
      max_tokens: 800,
      messages: [{ role: "system", content: systemPrompt }, ...messages],
    }),
  });

  const text = await resp.text();
  let data = {};
  try {
    data = JSON.parse(text);
  } catch {}

  if (!resp.ok) {
    const detail = data?.error?.message || text.slice(0, 200) || `HTTP ${resp.status}`;
    throw new Error(`[${model} @ ${cleanBase}] ${detail}`);
  }
  return data?.choices?.[0]?.message?.content?.trim() || "";
}

async function callAnthropic({ apiKey, baseUrl, model, systemPrompt, messages }) {
  const cleanBase = (baseUrl || "https://api.anthropic.com")
    .trim()
    .replace(/\/v1\/messages\/?$/, "")
    .replace(/\/v1\/?$/, "")
    .replace(/\/+$/, "");
  const url = `${cleanBase}/v1/messages`;

  const resp = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model,
      max_tokens: 800,
      temperature: 0.55,
      system: systemPrompt,
      messages,
    }),
  });

  const text = await resp.text();
  let data = {};
  try {
    data = JSON.parse(text);
  } catch {}

  if (!resp.ok) {
    const detail = data?.error?.message || text.slice(0, 200) || `HTTP ${resp.status}`;
    throw new Error(`[Anthropic ${model}] ${detail}`);
  }
  const textBlocks = (data?.content || [])
    .filter((b) => b.type === "text")
    .map((b) => b.text);
  return textBlocks.join("\n").trim();
}

async function callGemini({ apiKey, model, systemPrompt, messages }) {
  const cleanModel = (model || "gemini-3.8-flash").replace(/^models\//, "");
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    cleanModel
  )}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const contents = messages.map((m) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [{ text: m.content }],
  }));

  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents,
      generationConfig: {
        temperature: 0.55,
        maxOutputTokens: 800,
      },
    }),
  });

  const text = await resp.text();
  let data = {};
  try {
    data = JSON.parse(text);
  } catch {}

  if (!resp.ok) {
    const detail = data?.error?.message || text.slice(0, 200) || `HTTP ${resp.status}`;
    throw new Error(`[Gemini ${model}] ${detail}`);
  }
  const parts = data?.candidates?.[0]?.content?.parts || [];
  return parts.map((p) => p.text || "").join("").trim();
}

function redactSecrets(msg) {
  if (!msg) return "Unknown error";
  return String(msg)
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, "sk-***")
    .replace(/AIza[A-Za-z0-9_-]{8,}/g, "AIza***");
}

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  // Allow GET /api/chat?logs=1 (with sync auth) in the exact same function container
  // so warm /tmp logs and KV logs are both guaranteed reachable from the same Lambda!
  if (req.method === "GET" && (req.query?.logs === "1" || req.headers?.authorization || req.headers?.Authorization)) {
    if (!verifySyncAuth(req, process.env)) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    const limit = req.query?.limit || 200;
    const unhandledOnly = req.query?.unhandled === "1" || req.query?.unhandled === "true";
    const after = req.query?.after || "";
    const result = await readChatLogs(process.env, { limit, unhandledOnly, after });
    return res.status(200).json(result);
  }

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed. Use POST." });
  }

  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body || {};
    const rawMessages = Array.isArray(body.messages) ? body.messages : [];
    const sessionId =
      typeof body.sessionId === "string" && body.sessionId.trim()
        ? body.sessionId.trim().slice(0, 64)
        : "anon";

    const messages = rawMessages
      .filter(
        (m) =>
          m &&
          (m.role === "user" || m.role === "assistant") &&
          typeof m.content === "string" &&
          m.content.trim().length > 0
      )
      .slice(-12)
      .map((m) => ({
        role: m.role,
        content: m.content.trim().slice(0, 2000),
      }));

    if (messages.length === 0 || messages[messages.length - 1].role !== "user") {
      return res.status(400).json({ error: "Please provide a valid user message." });
    }

    const latestQuestion = messages[messages.length - 1].content;

    const apiKey = findRawApiKey(process.env);
    if (!apiKey) {
      return res.status(503).json({
        error:
          "Support assistant API key is not configured yet. In Vercel Project Settings -> Environment Variables, add OPENAI_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY, or DEEPSEEK_API_KEY, then Redeploy.",
      });
    }

    const provider = detectProvider(process.env, apiKey);
    const model = (process.env.LLM_MODEL || defaultModelFor(provider)).trim();
    const baseUrl = (
      process.env.OPENAI_BASE_URL ||
      process.env.LLM_BASE_URL ||
      defaultBaseUrlFor(provider)
    ).trim();

    const basePrompt = await loadSystemPrompt(process.env);
    const systemPrompt = `${basePrompt}\n${STATUS_TAG_INSTRUCTION}`;

    let rawReply = "";
    if (provider === "anthropic") {
      rawReply = await callAnthropic({
        apiKey,
        baseUrl: process.env.LLM_BASE_URL || "",
        model,
        systemPrompt,
        messages,
      });
    } else if (provider === "gemini") {
      rawReply = await callGemini({ apiKey, model, systemPrompt, messages });
    } else {
      rawReply = await callOpenAICompatible({ apiKey, baseUrl, model, systemPrompt, messages });
    }

    let { cleanReply, unhandled, reason } = parseReplyAndEscalation(rawReply, latestQuestion);

    if (!cleanReply) {
      cleanReply =
        "I don't want to guess on that and give you the wrong info — could you send a quick email to support@dfans.ai with your account email and the details? Our team will check on it and get right back to you.";
      unhandled = true;
      reason = "empty_upstream_reply";
    }

    // Record every user question + assistant answer + unhandled classification
    await appendChatLog(process.env, {
      sessionId,
      question: latestQuestion,
      reply: cleanReply,
      unhandled,
      reason,
      provider,
      model,
    });

    return res.status(200).json({ reply: cleanReply, unhandled });
  } catch (err) {
    console.error("Support chat error:", err);
    const safeDetail = redactSecrets(err?.message || err);
    return res.status(500).json({
      error: `LLM API Error: ${safeDetail}`,
    });
  }
};
