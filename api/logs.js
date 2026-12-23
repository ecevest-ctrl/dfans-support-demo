const crypto = require("crypto");
const { readChatLogs, verifySyncAuth } = require("./_logStore");

module.exports = async function handler(req, res) {
  const traceId = `trc_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
  res.setHeader("X-Trace-Id", traceId);
  res.setHeader("Access-Control-Allow-Origin", "https://dfans-support-demo.vercel.app");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, X-Sync-Timestamp, X-Sync-Signature"
  );

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  if (req.method !== "GET") {
    return res.status(405).json({ error: "Method not allowed. Use GET.", trace_id: traceId });
  }

  if (!verifySyncAuth(req, process.env)) {
    return res.status(401).json({ error: "Unauthorized", trace_id: traceId });
  }

  try {
    const limit = req.query?.limit || 200;
    const unhandledOnly = req.query?.unhandled === "1" || req.query?.unhandled === "true";
    const after = req.query?.after || "";
    const result = await readChatLogs(process.env, { limit, unhandledOnly, after });
    return res.status(200).json({ ...result, trace_id: traceId });
  } catch (err) {
    console.error(`[${traceId}] Read logs error:`, err);
    return res.status(500).json({ error: "Failed to read logs", trace_id: traceId });
  }
};
