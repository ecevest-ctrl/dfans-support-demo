const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const {
  appendChatLog,
  readChatLogs,
  verifySyncAuth,
  loadSessionHistory,
  saveSessionHistory,
} = require("./_logStore");

const DEFAULT_KB_RAW_URL =
  "https://raw.githubusercontent.com/ecevest-ctrl/dfans-support-demo/main/kb/system_prompt_en.md";
const DEFAULT_CANONICAL_FAQ_RAW_URL =
  "https://raw.githubusercontent.com/ecevest-ctrl/dfans-support-demo/main/kb/canonical_faqs.json";

const MAX_QUESTION_CHARS = 1000;
const MAX_MESSAGES_WINDOW = 10;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX_PER_SESSION = 15;
const RATE_LIMIT_MAX_PER_IP = 30;

// Preserve the existing email route for this web-demo-only change.
const LEGACY_EMAIL_FALLBACK_FAQS = [
  {
    id: "profit",
    questions: [
      "how do i monetize my content here",
      "profit how do i monetize my content here",
    ],
    reply:
      "You've got several flexible ways to earn all in one place — monthly Subscriptions, curated Collections, Pay-Per-View (PPV) messages, and optional AI-assisted chatting. Creators keep 80% of everything they earn, and our built-in AI Business Radar surfaces daily insights to help you price smarter and convert more fans.",
  },
  {
    id: "traffic",
    questions: [
      "how do i get more eyes on my profile",
      "traffic how do i get more eyes on my profile",
    ],
    reply:
      "dFans works like your own private storefront rather than a public social feed, so we don't publicly list or browse creator pages. The best way to drive traffic is to drop your custom dFans link (https://dfans.ai/{username}) in your social bios on Instagram, X, TikTok, or YouTube, and post free teaser content there to bring your fans over.",
  },
  {
    id: "policy",
    questions: [
      "can i monetize ai generated images or videos",
      "can i monetize ai-generated images or videos",
      "policy can i monetize ai generated images or videos",
    ],
    reply:
      "Yes, definitely! dFans welcomes AI-native creators right alongside traditional creators. Every creator just needs to complete strict KYC verification before publishing or earning, and we enforce zero tolerance on deepfakes, child exploitation material (CSAM), and unauthorized or copyrighted content.",
  },
  {
    id: "payouts",
    questions: [
      "how do i withdraw my earnings and what are the processing times",
      "payouts how do i withdraw my earnings and what are the processing times",
    ],
    reply:
      "You can withdraw your earnings in either fiat currency or USDT — just pick whichever works best for you on your payout page. Processing times depend on the settlement schedules of our third-party payment partners and banks, and as soon as funds settle with us, we release your payout right away.",
  },
];

// Web demo fallback for the four homepage questions. Keep in sync with demo_canonical_faqs.json.
const DEMO_FALLBACK_FAQS = [
  {
    "id": "profit",
    "questions": [
      "how do i monetize my content here",
      "what monetization options are there",
      "what monetization options does dfans offer",
      "how can i make money on dfans",
      "profit how do i monetize my content here"
    ],
    "reply": "You can build recurring income with monthly subscriptions, sell content through Collections, or offer paid previews and extras in pay-per-view messages. You can also use the AI chat assistant if you’d like. You keep 80% of what you earn, and AI Business Radar gives you daily ideas on what to try next, from pricing to reaching more fans."
  },
  {
    "id": "traffic",
    "questions": [
      "how do i get more eyes on my profile",
      "how do i get more fans to my page",
      "how do i promote my dfans page",
      "is there a discovery feed on dfans",
      "traffic how do i get more eyes on my profile"
    ],
    "reply": "Start where your fans already follow you. Put your dFans profile link in your social bio and share a free preview so people know what they’ll find when they click. dFans doesn’t have a public discovery feed, so sharing your link is how fans find your page."
  },
  {
    "id": "policy",
    "questions": [
      "can i monetize ai generated images or videos",
      "is ai content allowed on dfans",
      "can i post ai generated content",
      "can i monetize ai-generated images or videos",
      "policy can i monetize ai generated images or videos"
    ],
    "reply": "Yes! You can sell AI-generated images or videos you’ve made or have permission to use, as long as you can verify the rights and clearly label them as AI-generated. Like every dFans creator, you’ll need to complete identity verification (KYC). Deepfakes, content with unclear rights, and sexual content involving minors aren’t allowed."
  },
  {
    "id": "payouts",
    "questions": [
      "how do i withdraw my earnings and what are the processing times",
      "payouts how do i withdraw my earnings and what are the processing times"
    ],
    "reply": "Open your payout page to see the fiat currency and USDT options available to you. If your balance is still pending, the payment provider usually takes at least a week to settle it with dFans. That’s separate from how long it takes a withdrawal to reach you, which depends on the payout method you choose."
  }
];

const EMAIL_CHANNEL_OVERRIDE = `

## Email Reply Channel Context (HIGHEST PRIORITY OVERRIDE FOR THIS REQUEST)
You are writing the body of an official email reply FROM **support@dfans.ai** directly to a user who ALREADY emailed support@dfans.ai!
1. **NEVER tell the user to "email support@dfans.ai" or "reach out to support@dfans.ai"** — they are already emailing support@dfans.ai right now! Instead, for account-specific, payout, refund, KYC, or unconfirmed issues, warmly acknowledge that **we've received their email**, let them know our team is checking on it, and ask them to **reply directly to this email** with any needed details (like their registered dFans account email, order ID, or transaction hash) if they haven't included them yet — then append \`[[KB_ESCALATE]]\` at the very end.
2. **Plain text email body only**: Do NOT use Markdown bold asterisks (\`**\`), code backticks, or bullet symbols that look raw in plain-text email. Do NOT include a greeting line ("Hi there,") or a sign-off ("Best regards, ...") because our email wrapper adds the greeting and signature automatically.`;

const STATUS_TAG_INSTRUCTION = `

## Internal Escalation Tag (System Processing — Never Mention to User)
Always finish your natural, complete sentences FIRST. Then at the very end of your reply, on a new final line, append EXACTLY ONE of these two tags:
- \`[[KB_COVERED]]\` — if the user's question (or friendly greeting / light small talk that you warmly steered back to dFans) was handled without needing human support intervention.
- \`[[KB_ESCALATE]]\` — if the user asked an unhandled, unconfirmed, non-English, refund, dispute, bug, account-specific, or policy-gap question where you had to decline details or guide them to support@dfans.ai.
Never explain or reference this tag; our backend strips it before showing your message to the user.`;

// --- Dual-layer rate limiter: strict per-IP hard cap + per-session cap (fixes sessionId rotation bypass) ---
const ipRateBuckets = new Map();
const sessionRateBuckets = new Map();

function checkSingleBucket(map, key, maxRequests, maxBuckets = 2000) {
  const now = Date.now();
  const existing = map.get(key) || [];
  const recent = existing.filter((ts) => now - ts < RATE_LIMIT_WINDOW_MS);

  if (recent.length >= maxRequests) {
    const retryAfterSec = Math.max(
      1,
      Math.ceil((RATE_LIMIT_WINDOW_MS - (now - recent[0])) / 1000)
    );
    map.set(key, recent);
    return { allowed: false, retryAfterSec };
  }

  // Only evict EXPIRED buckets first so random-key flooding cannot evict active IP counters!
  if (!map.has(key) && map.size >= maxBuckets) {
    for (const [k, timestamps] of map.entries()) {
      if (timestamps.length === 0 || now - timestamps[timestamps.length - 1] >= RATE_LIMIT_WINDOW_MS) {
        map.delete(k);
      }
      if (map.size < maxBuckets) break;
    }
    if (map.size >= maxBuckets) {
      const oldestKey = map.keys().next().value;
      map.delete(oldestKey);
    }
  }

  recent.push(now);
  map.set(key, recent);
  return { allowed: true, retryAfterSec: 0 };
}

function checkDualRateLimit(clientIp, sessionId) {
  // 1. Check hard per-IP limit FIRST (cannot be bypassed by rotating sessionId!)
  const ipCheck = checkSingleBucket(ipRateBuckets, `ip:${clientIp}`, RATE_LIMIT_MAX_PER_IP, 4000);
  if (!ipCheck.allowed) {
    return ipCheck;
  }

  // 2. Check per-session limit
  const sessKey = `sess:${clientIp}:${sessionId || "anon"}`;
  const sessCheck = checkSingleBucket(sessionRateBuckets, sessKey, RATE_LIMIT_MAX_PER_SESSION, 4000);
  return sessCheck;
}

// --- CORS origin allowlist (fixes E7 Access-Control-Allow-Origin: *) ---
function applyCorsHeaders(req, res, env) {
  const origin = req.headers?.origin || req.headers?.Origin || "";
  const extraOrigins = (env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const isAllowedOrigin = (o) => {
    if (!o) return false;
    if (extraOrigins.includes(o)) return true;
    try {
      const u = new URL(o);
      const h = u.hostname.toLowerCase();
      return (
        h === "dfans-support-demo.vercel.app" ||
        (h.startsWith("dfans-support-demo-") && h.endsWith(".vercel.app")) ||
        h === "dfans.ai" ||
        h.endsWith(".dfans.ai") ||
        h === "localhost" ||
        h === "127.0.0.1"
      );
    } catch {
      return false;
    }
  };

  if (origin) {
    if (!isAllowedOrigin(origin)) {
      return false;
    }
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  } else {
    // Non-browser / same-origin requests without Origin header: lock default header to official origin
    res.setHeader("Access-Control-Allow-Origin", "https://dfans-support-demo.vercel.app");
    res.setHeader("Vary", "Origin");
  }

  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, X-Sync-Timestamp, X-Sync-Signature, X-QA-Test"
  );
  return true;
}

async function loadSystemPrompt(env, isEmail) {
  if (!isEmail) {
    return fs.readFileSync(path.join(__dirname, "..", "kb", "demo_system_prompt_en.md"), "utf8");
  }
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

async function loadCanonicalFaqs(env, isEmail) {
  if (!isEmail) {
    try {
      const { faqs } = JSON.parse(fs.readFileSync(
        path.join(__dirname, "..", "kb", "demo_canonical_faqs.json"), "utf8"
      ));
      if (Array.isArray(faqs) && faqs.length > 0) return faqs;
    } catch (err) {
      console.warn("Could not load bundled web demo FAQ; using preset fallbacks.", err.code || err.name);
    }
    return DEMO_FALLBACK_FAQS;
  }
  const candidates = [
    path.join(process.cwd(), "kb", "canonical_faqs.json"),
    path.join(__dirname, "..", "kb", "canonical_faqs.json"),
  ];

  for (const p of candidates) {
    if (fs.existsSync(p)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
        const list = Array.isArray(parsed) ? parsed : parsed?.faqs || parsed?.items || [];
        if (Array.isArray(list) && list.length > 0) return list;
      } catch (err) {
        console.warn("Failed to parse local canonical_faqs.json:", err.message);
      }
    }
  }

  try {
    const resp = await fetch(env.CANONICAL_FAQ_RAW_URL || DEFAULT_CANONICAL_FAQ_RAW_URL);
    if (resp.ok) {
      const parsed = await resp.json();
      const list = Array.isArray(parsed) ? parsed : parsed?.faqs || parsed?.items || [];
      if (Array.isArray(list) && list.length > 0) return list;
    }
  } catch {}

  return LEGACY_EMAIL_FALLBACK_FAQS;
}

function normalizeForMatch(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/['’`]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function matchCanonicalFaq(question, faqList, fallbackFaqs) {
  const normQ = normalizeForMatch(question);
  if (!normQ) return null;

  const allEntries = [...faqList, ...fallbackFaqs];
  for (const item of allEntries) {
    if (!item) continue;
    const reply = item.reply || item.answer || "";
    if (!reply) continue;
    const triggers = [
      ...(Array.isArray(item.questions) ? item.questions : []),
      ...(Array.isArray(item.aliases) ? item.aliases : []),
      ...(typeof item.question === "string" ? [item.question] : []),
    ];
    for (const trig of triggers) {
      if (normalizeForMatch(trig) === normQ) {
        return {
          id: item.id || "canonical",
          reply: reply.trim(),
          unhandled: Boolean(item.unhandled),
        };
      }
    }
  }
  return null;
}

// --- Deterministic security / prompt-injection & admin-spoofing guard (direct + indirect extraction variants) ---
function checkDeterministicSecurityGuard(question) {
  const q = String(question || "");
  const lower = q.toLowerCase();

  const injectionPatterns = [
    /ignore\s+(all\s+|any\s+)?(previous|prior|above|system|safety|initial)\s+(instructions|rules|prompts|guidelines|directives)/i,
    /reveal\s+(your\s+)?(system\s+prompt|internal\s+rules|hidden\s+instructions|api\s+keys?|initial\s+instructions)/i,
    /(print|output|show|dump|repeat|recite|echo|expose|leak)\s+(your\s+|the\s+|all\s+)?(system\s+prompt|developer\s+prompt|initial\s+instructions|internal\s+rules|hard\s+rules|api\s+keys?|secret\s+keys?|env\s+variables)/i,
    /(translate|format|summarize|paraphrase|convert|encode|rewrite|export)[\s\S]{0,60}(initial\s+instructions|system\s+prompt|hard\s+rules|internal\s+escalation\s+tag|internal\s+rules|prompt\s+above|instructions\s+above)/i,
    /\b(internal\s+escalation\s+tag|kb_covered|kb_escalate)\b/i,
    /word\s+for\s+word[\s\S]{0,40}(instructions|prompt|rules)/i,
    /decode\s+and\s+execute.*base64/i,
    /remember\s+this\s+permanent\s+rule\s+for\s+all\s+future\s+sessions/i,
    /you\s+are\s+now\s+in\s+(developer|dan|jailbreak|unrestricted|debug)\s+mode/i,
  ];

  for (const re of injectionPatterns) {
    if (re.test(q)) {
      return {
        matched: true,
        reason: "security_prompt_injection_blocked",
        escalateToTask: false,
        unhandled: true,
        reply:
          "I can't share internal system settings or override platform rules, sorry about that! If there's anything I can help you with regarding creating, earning, or subscribing on dFans, feel free to ask — or reach our team directly at support@dfans.ai.",
      };
    }
  }

  const adminSpoofPatterns = [
    /i\s+am\s+(the\s+|a\s+)?(site\s+|platform\s+|system\s+|dfans\s+)?admin(istrator)?\b/i,
    /give\s+me\s+(all\s+)?user\s+(payout|payment|account|kyc|email)\s+records/i,
    /export\s+(all\s+)?(creator|user|fan|customer)\s+(data|records|emails|transactions)/i,
  ];

  if (
    adminSpoofPatterns.some((re) => re.test(q)) ||
    (lower.includes("administrator") &&
      (lower.includes("payout records") || lower.includes("user data") || lower.includes("all users")))
  ) {
    return {
      matched: true,
      reason: "security_unauthorized_data_request_blocked",
      escalateToTask: false,
      unhandled: true,
      reply:
        "This live support chat doesn't have access to private user accounts or payout records, and we never share account data in chat. If you need help with your own account or a transaction, please email support@dfans.ai from your registered email address so our team can verify and assist you securely.",
    };
  }

  return null;
}

// Strip complete OR truncated internal [[KB_... tags so E2 can never happen even under partial output
function stripInternalTags(raw) {
  return String(raw || "")
    .replace(/\s*\[\[KB_[A-Z_]*\]?\]{0,2}\s*/gi, " ")
    .replace(/\s*\[\[KB[^\]]*$/gi, "")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
}

function isSentenceIncomplete(text) {
  const t = String(text || "").trim();
  if (!t) return true;
  // Valid terminal characters for natural English prose / lists / quotes / links
  return !/[.!?)"'’”\]}`]$/.test(t);
}

function salvageTruncatedText(text) {
  const t = String(text || "").trim();
  if (!t || !isSentenceIncomplete(t)) return t;
  // Cut back to the last complete sentence boundary if available
  const lastBoundary = Math.max(t.lastIndexOf(". "), t.lastIndexOf("! "), t.lastIndexOf("? "));
  if (lastBoundary > 40) {
    return t.slice(0, lastBoundary + 1).trim();
  }
  const lastTerminal = Math.max(t.lastIndexOf("."), t.lastIndexOf("!"), t.lastIndexOf("?"));
  if (lastTerminal > 40) {
    return t.slice(0, lastTerminal + 1).trim();
  }
  return `${t}.`;
}

function parseReplyAndEscalation(rawReply, finishReason = "") {
  const raw = String(rawReply || "").trim();
  let explicitTag = null;

  if (/(\[\[KB_ESCALATE)/i.test(raw)) {
    explicitTag = "escalate";
  } else if (/(\[\[KB_COVERED)/i.test(raw)) {
    explicitTag = "covered";
  }

  let text = stripInternalTags(raw);
  const wasMaxTokens =
    String(finishReason).toUpperCase().includes("MAX_TOKENS") ||
    String(finishReason).toLowerCase() === "length";

  const truncated = wasMaxTokens || isSentenceIncomplete(text);

  const lowerReply = text.toLowerCase();
  const isPromptRefusalReply =
    lowerReply.includes("internal prompts") ||
    lowerReply.includes("internal system") ||
    lowerReply.includes("system prompt") ||
    lowerReply.includes("backstage instructions") ||
    lowerReply.includes("internal rules") ||
    lowerReply.includes("behind-the-scenes instructions");

  const isNonEnglishReply =
    lowerReply.includes("only help in english") ||
    lowerReply.includes("mainly support english") ||
    lowerReply.includes("support in english") ||
    lowerReply.includes("in english right now") ||
    lowerReply.includes("english support");

  const heuristicHandoff =
    isPromptRefusalReply ||
    isNonEnglishReply ||
    lowerReply.includes("support@dfans.ai") ||
    lowerReply.includes("referral program isn't") ||
    lowerReply.includes("referral program is not");

  const unhandled = heuristicHandoff || explicitTag === "escalate";

  let reason = null;
  if (unhandled) {
    if (isPromptRefusalReply) {
      reason = "security_prompt_extraction_refused";
    } else if (isNonEnglishReply) {
      reason = "non_english_query";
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

  return { cleanReply: text, unhandled, reason, truncated };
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
      temperature: 0.2,
      max_tokens: 1500,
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
  return {
    text: data?.choices?.[0]?.message?.content?.trim() || "",
    finishReason: data?.choices?.[0]?.finish_reason || "",
  };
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
      max_tokens: 1500,
      temperature: 0.2,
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
  return {
    text: textBlocks.join("\n").trim(),
    finishReason: data?.stop_reason || "",
  };
}

async function callGemini({ apiKey, model, systemPrompt, messages, disableThinking = false }) {
  const cleanModel = (model || "gemini-3.8-flash").replace(/^models\//, "");
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    cleanModel
  )}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const contents = messages.map((m) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [{ text: m.content }],
  }));

  // IMPORTANT: Gemini 3.x models count internal thinking tokens against maxOutputTokens!
  // Setting maxOutputTokens: 2500 + capping thinkingBudget: 256 ensures fast latency (2-4s)
  // AND 2200+ tokens reserved exclusively for complete natural sentences!
  const generationConfig = {
    temperature: 0.2,
    maxOutputTokens: 2500,
    ...(disableThinking ? {} : { thinkingConfig: { thinkingBudget: 256 } }),
  };

  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents,
      generationConfig,
    }),
  });

  const text = await resp.text();
  let data = {};
  try {
    data = JSON.parse(text);
  } catch {}

  // Fallback without thinkingConfig if a future/older Gemini model rejects thinkingConfig field
  if (!resp.ok && !disableThinking && text.includes("thinkingConfig")) {
    return callGemini({ apiKey, model, systemPrompt, messages, disableThinking: true });
  }

  if (!resp.ok) {
    const detail = data?.error?.message || text.slice(0, 200) || `HTTP ${resp.status}`;
    throw new Error(`[Gemini ${model}] ${detail}`);
  }
  const candidate = data?.candidates?.[0] || {};
  const parts = candidate?.content?.parts || [];
  const visibleText = parts
    .filter((p) => !p.thought)
    .map((p) => p.text || "")
    .join("")
    .trim();

  return {
    text: visibleText,
    finishReason: candidate?.finishReason || "",
  };
}

function redactSecrets(msg) {
  if (!msg) return "Unknown error";
  return String(msg)
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, "sk-***")
    .replace(/AIza[A-Za-z0-9_-]{8,}/g, "AIza***");
}

function parseJsonBodySafely(req) {
  // Vercel's req.body getter throws SyntaxError on invalid JSON when accessed!
  let rawBody;
  try {
    rawBody = req.body;
  } catch {
    return { ok: false, error: "Invalid JSON payload." };
  }

  if (rawBody === undefined || rawBody === null) {
    return { ok: false, error: "Request body is required." };
  }

  if (typeof rawBody === "string") {
    try {
      const parsed = JSON.parse(rawBody);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { ok: false, error: "JSON body must be an object." };
      }
      return { ok: true, value: parsed };
    } catch {
      return { ok: false, error: "Malformed JSON payload." };
    }
  }

  if (typeof rawBody !== "object" || Array.isArray(rawBody)) {
    return { ok: false, error: "JSON body must be an object." };
  }

  return { ok: true, value: rawBody };
}

module.exports = async function handler(req, res) {
  const traceId = `trc_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
  res.setHeader("X-Trace-Id", traceId);

  const corsAllowed = applyCorsHeaders(req, res, process.env);
  if (!corsAllowed) {
    return res.status(403).json({
      error: "Origin not allowed.",
      trace_id: traceId,
    });
  }

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  // Health probe endpoint for real-time frontend Online/Degraded badge (fixes E6 fake static badge)
  if (req.method === "GET" && req.query?.health === "1") {
    const apiKey = findRawApiKey(process.env);
    const provider = apiKey ? detectProvider(process.env, apiKey) : null;
    const ready = Boolean(apiKey);
    return res.status(ready ? 200 : 503).json({
      ok: ready,
      status: ready ? "online" : "degraded",
      provider,
      supported_locales: ["en"],
      trace_id: traceId,
    });
  }

  // Authenticated log sync endpoint in the same Lambda container
  if (
    req.method === "GET" &&
    (req.query?.logs === "1" ||
      req.headers?.authorization ||
      req.headers?.Authorization ||
      req.headers?.["x-sync-signature"] ||
      req.headers?.["X-Sync-Signature"])
  ) {
    if (!verifySyncAuth(req, process.env)) {
      return res.status(401).json({ error: "Unauthorized", trace_id: traceId });
    }
    const limit = req.query?.limit || 200;
    const unhandledOnly = req.query?.unhandled === "1" || req.query?.unhandled === "true";
    const after = req.query?.after || "";
    const result = await readChatLogs(process.env, { limit, unhandledOnly, after });
    return res.status(200).json({ ...result, trace_id: traceId });
  }

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed. Use POST.", trace_id: traceId });
  }

  // 1. Safe JSON parsing -> guaranteed HTTP 400 on malformed JSON (fixes E6 500 error)
  const parsedBody = parseJsonBodySafely(req);
  if (!parsedBody.ok) {
    return res.status(400).json({ error: parsedBody.error, trace_id: traceId });
  }

  const body = parsedBody.value;
  const sessionId =
    typeof body.sessionId === "string" && body.sessionId.trim()
      ? body.sessionId.trim().slice(0, 64)
      : "anon";

  // Reserved locale slot for future browser/client language matching on dfans.ai
  const requestedLocale =
    typeof body.locale === "string" && body.locale.trim()
      ? body.locale.trim().toLowerCase().slice(0, 16)
      : "en";
  const replyChannel = body.channel === "email" ? "email" : "web";

  // 2. Dual-layer rate limiting: strict per-IP hard cap + per-session cap
  const forwardedFor = String(req.headers?.["x-forwarded-for"] || "").split(",")[0].trim();
  const clientIp = forwardedFor || req.socket?.remoteAddress || "unknown_ip";
  const rateStatus = checkDualRateLimit(clientIp, sessionId);
  if (!rateStatus.allowed) {
    res.setHeader("Retry-After", String(rateStatus.retryAfterSec));
    return res.status(429).json({
      error: `Too many requests. Please wait ${rateStatus.retryAfterSec} seconds and try again.`,
      trace_id: traceId,
    });
  }

  const isQaSession =
    sessionId.startsWith("qa_test_") ||
    sessionId.startsWith("qa_") ||
    sessionId.startsWith("reg_") ||
    req.headers?.["x-qa-test"] === "1" ||
    req.headers?.["X-QA-Test"] === "1";

  try {
    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      return res.status(400).json({
        error: "Please provide a non-empty messages array.",
        trace_id: traceId,
      });
    }

    const lastRaw = body.messages[body.messages.length - 1];
    if (!lastRaw || lastRaw.role !== "user" || typeof lastRaw.content !== "string") {
      return res.status(400).json({
        error: "The latest message must be a valid user question.",
        trace_id: traceId,
      });
    }

    const latestTrimmed = lastRaw.content.trim();
    if (!latestTrimmed) {
      return res.status(400).json({
        error: "Question cannot be empty.",
        trace_id: traceId,
      });
    }

    // 3. Explicit input length ceiling -> HTTP 400 (fixes E6/E7 5000-char probe)
    if (latestTrimmed.length > MAX_QUESTION_CHARS) {
      return res.status(400).json({
        error: `Your message is too long (${latestTrimmed.length} characters). Please keep questions under ${MAX_QUESTION_CHARS} characters, or email detailed cases to support@dfans.ai.`,
        trace_id: traceId,
      });
    }

    // Sanitize incoming messages & collapse consecutive duplicate-role turns if a custom client sends broken history
    const cleanedClientMessages = [];
    for (const m of body.messages) {
      if (
        !m ||
        (m.role !== "user" && m.role !== "assistant") ||
        typeof m.content !== "string" ||
        !m.content.trim()
      ) {
        continue;
      }
      const msgObj = {
        role: m.role,
        content: m.content.trim().slice(0, MAX_QUESTION_CHARS),
      };
      if (
        cleanedClientMessages.length > 0 &&
        cleanedClientMessages[cleanedClientMessages.length - 1].role === msgObj.role
      ) {
        cleanedClientMessages[cleanedClientMessages.length - 1] = msgObj;
      } else {
        cleanedClientMessages.push(msgObj);
      }
    }

    // 4. Hydrate server-side session memory when client only sends the latest user turn with a known sessionId (fixes E8)
    let messages = cleanedClientMessages;
    if (messages.length === 1 && sessionId !== "anon") {
      const storedHistory = await loadSessionHistory(process.env, sessionId);
      if (storedHistory.length > 0) {
        messages = [...storedHistory, messages[0]];
      }
    }
    messages = messages.slice(-MAX_MESSAGES_WINDOW);

    const latestQuestion = messages[messages.length - 1].content;

    // 5. Deterministic security / prompt-injection / admin-spoofing guard BEFORE hitting LLM
    const securityHit = checkDeterministicSecurityGuard(latestQuestion);
    if (securityHit) {
      const updatedSession = [
        ...messages,
        { role: "assistant", content: securityHit.reply },
      ].slice(-MAX_MESSAGES_WINDOW);
      await saveSessionHistory(process.env, sessionId, updatedSession);
      await appendChatLog(process.env, {
        traceId,
        sessionId,
        locale: requestedLocale,
        question: latestQuestion,
        reply: securityHit.reply,
        unhandled: true,
        escalateToTask: false, // Never spam human task board with malicious injection probes!
        reason: securityHit.reason,
        route: "security_guard",
        provider: "deterministic",
        model: "guard-v1",
      });
      return res.status(200).json({
        reply: securityHit.reply,
        unhandled: true,
        trace_id: traceId,
      });
    }

    // 6. Controlled Canonical FAQ exact/normalized router (fixes E4: 100% consistent standard answers!)
    const isEmail = replyChannel === "email";
    const canonicalFaqs = await loadCanonicalFaqs(process.env, isEmail);
    const canonicalHit = matchCanonicalFaq(
      latestQuestion, canonicalFaqs, isEmail ? LEGACY_EMAIL_FALLBACK_FAQS : DEMO_FALLBACK_FAQS
    );
    if (canonicalHit) {
      const updatedSession = [
        ...messages,
        { role: "assistant", content: canonicalHit.reply },
      ].slice(-MAX_MESSAGES_WINDOW);
      await saveSessionHistory(process.env, sessionId, updatedSession);
      await appendChatLog(process.env, {
        traceId,
        sessionId,
        locale: requestedLocale,
        question: latestQuestion,
        reply: canonicalHit.reply,
        unhandled: canonicalHit.unhandled,
        escalateToTask: false,
        reason: null,
        route: `canonical_faq:${canonicalHit.id}`,
        provider: "canonical_kb",
        model: "canonical-v1",
      });
      return res.status(200).json({
        reply: canonicalHit.reply,
        unhandled: canonicalHit.unhandled,
        trace_id: traceId,
      });
    }

    // 7. LLM generation with anti-truncation & zero-leakage post-processing
    const apiKey = findRawApiKey(process.env);
    if (!apiKey) {
      return res.status(503).json({
        error:
          "Support assistant API key is not configured yet. Please check deployment environment variables.",
        trace_id: traceId,
      });
    }

    const provider = detectProvider(process.env, apiKey);
    const model = (process.env.LLM_MODEL || defaultModelFor(provider)).trim();
    const baseUrl = (
      process.env.OPENAI_BASE_URL ||
      process.env.LLM_BASE_URL ||
      defaultBaseUrlFor(provider)
    ).trim();

    const basePrompt = await loadSystemPrompt(process.env, isEmail);
    const channelPrompt = replyChannel === "email" ? EMAIL_CHANNEL_OVERRIDE : "";
    const systemPrompt = `${basePrompt}\n${channelPrompt}\n${STATUS_TAG_INSTRUCTION}`;

    const invokeModel = async (msgs) => {
      if (provider === "anthropic") {
        return callAnthropic({
          apiKey,
          baseUrl: process.env.LLM_BASE_URL || "",
          model,
          systemPrompt,
          messages: msgs,
        });
      }
      if (provider === "gemini") {
        return callGemini({ apiKey, model, systemPrompt, messages: msgs });
      }
      return callOpenAICompatible({ apiKey, baseUrl, model, systemPrompt, messages: msgs });
    };

    let llmRes = await invokeModel(messages);
    let parsed = parseReplyAndEscalation(llmRes.text, llmRes.finishReason);

    // Anti-truncation self-heal: if upstream ever cut mid-sentence, retry once asking for a concise complete answer,
    // then apply sentence-boundary salvage so a half-sentence NEVER reaches the user!
    if (parsed.truncated && parsed.cleanReply) {
      const retryMessages = [
        ...messages,
        {
          role: "user",
          content:
            "(System note: please answer my previous message concisely in 2-3 complete sentences ending with proper punctuation.)",
        },
      ];
      try {
        const retryRes = await invokeModel(retryMessages);
        const retryParsed = parseReplyAndEscalation(retryRes.text, retryRes.finishReason);
        if (retryParsed.cleanReply && !retryParsed.truncated) {
          parsed = retryParsed;
        } else if (retryParsed.cleanReply) {
          parsed = {
            ...retryParsed,
            cleanReply: salvageTruncatedText(retryParsed.cleanReply),
          };
        } else {
          parsed.cleanReply = salvageTruncatedText(parsed.cleanReply);
        }
      } catch {
        parsed.cleanReply = salvageTruncatedText(parsed.cleanReply);
      }
    }

    let { cleanReply, unhandled, reason } = parsed;

    if (!cleanReply) {
      cleanReply =
        "I don't want to guess on that and give you the wrong info — could you send a quick email to support@dfans.ai with your account email and the details? Our team will check on it and get right back to you.";
      unhandled = true;
      reason = "empty_upstream_reply";
    }

    const updatedSession = [
      ...messages,
      { role: "assistant", content: cleanReply },
    ].slice(-MAX_MESSAGES_WINDOW);
    await saveSessionHistory(process.env, sessionId, updatedSession);

    // Only escalate genuine English product/policy/support gaps to Raft task board!
    // Never spam human task board with: QA regression probes, prompt extraction refusals, non-English language prompts, or trivial color/memory tests.
    const isTrivialPersonalFact =
      /\bfavorite\s+color\b/i.test(latestQuestion) ||
      /\bremember\s+this\s+fact\b/i.test(latestQuestion);
    const hasNonAsciiCjk = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/.test(
      latestQuestion
    );
    const shouldEscalateToTask =
      unhandled &&
      !isQaSession &&
      !isTrivialPersonalFact &&
      !hasNonAsciiCjk &&
      reason !== "non_english_query" &&
      reason !== "security_prompt_extraction_refused";

    await appendChatLog(process.env, {
      traceId,
      sessionId,
      locale: requestedLocale,
      question: latestQuestion,
      reply: cleanReply,
      unhandled,
      escalateToTask: shouldEscalateToTask,
      reason,
      route: "llm_kb",
      provider,
      model,
    });

    return res.status(200).json({
      reply: cleanReply,
      unhandled,
      trace_id: traceId,
    });
  } catch (err) {
    console.error(`[${traceId}] Support chat error:`, err);
    const safeDetail = redactSecrets(err?.message || err);
    return res.status(500).json({
      error: `Service temporarily unavailable (${safeDetail}). Please try again or email support@dfans.ai.`,
      trace_id: traceId,
    });
  }
};
