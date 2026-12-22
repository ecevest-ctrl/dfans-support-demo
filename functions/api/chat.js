import { readFile } from "node:fs/promises";
import path from "node:path";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Content-Type": "application/json; charset=utf-8",
};

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: CORS_HEADERS });
}

async function loadSystemPrompt(env) {
  if (env.SYSTEM_PROMPT_OVERRIDE) return env.SYSTEM_PROMPT_OVERRIDE;
  try {
    const kbPath = path.join(process.cwd(), "kb", "system_prompt_en.md");
    return await readFile(kbPath, "utf8");
  } catch {
    const rawUrl =
      env.KB_RAW_URL ||
      "https://raw.githubusercontent.com/ecevest-ctrl/dfans-support-demo/main/kb/system_prompt_en.md";
    const resp = await fetch(rawUrl);
    if (!resp.ok) throw new Error(`Failed to fetch KB (${resp.status})`);
    return await resp.text();
  }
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
  if (provider === "anthropic") return env.ANTHROPIC_API_KEY || env.LLM_API_KEY || "";
  if (provider === "gemini") return env.GEMINI_API_KEY || env.GOOGLE_API_KEY || env.LLM_API_KEY || "";
  return env.OPENAI_API_KEY || env.LLM_API_KEY || "";
}

export async function onRequestOptions() {
  return new Response(null, { status: 200, headers: CORS_HEADERS });
}

export async function onRequestPost(context) {
  const { request, env } = context;

  try {
    const body = await request.json().catch(() => ({}));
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
      return jsonResponse({ error: "Please provide a valid user message." }, 400);
    }

    const provider = detectProvider(env);
    const apiKey = getApiKey(provider, env);
    if (!apiKey) {
      return jsonResponse(
        {
          error:
            "Support assistant API key is not configured yet. Please set OPENAI_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY, or LLM_API_KEY in deployment environment variables.",
        },
        503
      );
    }

    const systemPrompt = await loadSystemPrompt(env);
    const model = env.LLM_MODEL || "";
    const baseUrl = env.OPENAI_BASE_URL || env.LLM_BASE_URL || "";

    let reply = "";
    if (provider === "anthropic") {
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
          temperature: 0.55,
          system: systemPrompt,
          messages,
        }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(data?.error?.message || `Anthropic API error (${resp.status})`);
      reply = (data?.content || [])
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("\n")
        .trim();
    } else if (provider === "gemini") {
      const modelName = (model || "gemini-3.8-flash").replace(/^models\//, "");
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
          generationConfig: { temperature: 0.55, maxOutputTokens: 800 },
        }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(data?.error?.message || `Gemini API error (${resp.status})`);
      reply = (data?.candidates?.[0]?.content?.parts || [])
        .map((p) => p.text || "")
        .join("")
        .trim();
    } else {
      const url = `${(baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "")}/chat/completions`;
      const resp = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: model || "gpt-4o-mini",
          temperature: 0.55,
          max_tokens: 800,
          messages: [{ role: "system", content: systemPrompt }, ...messages],
        }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(data?.error?.message || `Upstream API error (${resp.status})`);
      reply = data?.choices?.[0]?.message?.content?.trim() || "";
    }

    if (!reply) {
      reply =
        "Thanks for your question! I want to make sure you get accurate information, so please email support@dfans.ai with your account email and the details — our team will look into it and get back to you directly.";
    }

    return jsonResponse({ reply });
  } catch (err) {
    console.error("Support chat error:", err);
    return jsonResponse(
      { error: "Unable to process your request right now. Please try again or email support@dfans.ai." },
      500
    );
  }
}
