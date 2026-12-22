const fs = require("fs");
const path = require("path");

function loadSystemPrompt() {
  const kbPath = path.join(process.cwd(), "kb", "system_prompt_en.md");
  return fs.readFileSync(kbPath, "utf8");
}

function detectProvider(env) {
  if (env.LLM_PROVIDER) return env.LLM_PROVIDER.toLowerCase();
  if (env.OPENAI_API_KEY) return "openai";
  if (env.ANTHROPIC_API_KEY) return "anthropic";
  if (env.GEMINI_API_KEY || env.GOOGLE_API_KEY) return "gemini";

  const key = env.LLM_API_KEY || "";
  if (key.startsWith("sk-ant-")) return "anthropic";
  if (key.startsWith("AIza")) return "gemini";
  return "openai";
}

function getApiKey(provider, env) {
  if (provider === "anthropic") {
    return env.ANTHROPIC_API_KEY || env.LLM_API_KEY || "";
  }
  if (provider === "gemini") {
    return env.GEMINI_API_KEY || env.GOOGLE_API_KEY || env.LLM_API_KEY || "";
  }
  return env.OPENAI_API_KEY || env.LLM_API_KEY || "";
}

async function callOpenAICompatible({ apiKey, baseUrl, model, systemPrompt, messages }) {
  const url = `${(baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "")}/chat/completions`;
  const resp = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: model || "gpt-4o-mini",
      temperature: 0.2,
      max_tokens: 800,
      messages: [{ role: "system", content: systemPrompt }, ...messages],
    }),
  });

  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data?.error?.message || `Upstream API error (${resp.status})`);
  }
  return data?.choices?.[0]?.message?.content?.trim() || "";
}

async function callAnthropic({ apiKey, baseUrl, model, systemPrompt, messages }) {
  const url = `${(baseUrl || "https://api.anthropic.com").replace(/\/+$/, "")}/v1/messages`;
  const resp = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: model || "claude-3-5-haiku-latest",
      max_tokens: 800,
      temperature: 0.2,
      system: systemPrompt,
      messages,
    }),
  });

  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data?.error?.message || `Anthropic API error (${resp.status})`);
  }
  const textBlocks = (data?.content || [])
    .filter((b) => b.type === "text")
    .map((b) => b.text);
  return textBlocks.join("\n").trim();
}

async function callGemini({ apiKey, model, systemPrompt, messages }) {
  const modelName = model || "gemini-2.0-flash";
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    modelName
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
        temperature: 0.2,
        maxOutputTokens: 800,
      },
    }),
  });

  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data?.error?.message || `Gemini API error (${resp.status})`);
  }
  const parts = data?.candidates?.[0]?.content?.parts || [];
  return parts.map((p) => p.text || "").join("").trim();
}

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed. Use POST." });
  }

  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body || {};
    const rawMessages = Array.isArray(body.messages) ? body.messages : [];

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

    const systemPrompt = loadSystemPrompt();
    const provider = detectProvider(process.env);
    const apiKey = getApiKey(provider, process.env);

    if (!apiKey) {
      return res.status(503).json({
        error:
          "Support assistant API key is not configured yet. Please set OPENAI_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY, or LLM_API_KEY in deployment environment variables.",
      });
    }

    const model = process.env.LLM_MODEL || "";
    const baseUrl = process.env.OPENAI_BASE_URL || process.env.LLM_BASE_URL || "";

    let reply = "";
    if (provider === "anthropic") {
      reply = await callAnthropic({ apiKey, baseUrl, model, systemPrompt, messages });
    } else if (provider === "gemini") {
      reply = await callGemini({ apiKey, model, systemPrompt, messages });
    } else {
      reply = await callOpenAICompatible({ apiKey, baseUrl, model, systemPrompt, messages });
    }

    if (!reply) {
      reply =
        "Thanks for your question! I want to make sure you get accurate information, so please email support@dfans.ai with your account email and the details — our team will look into it and get back to you directly.";
    }

    return res.status(200).json({ reply });
  } catch (err) {
    console.error("Support chat error:", err);
    return res.status(500).json({
      error: "Unable to process your request right now. Please try again or email support@dfans.ai.",
    });
  }
};
