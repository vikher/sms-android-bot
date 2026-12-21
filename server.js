import fs from "fs/promises";
import express from "express";
import Anthropic from "@anthropic-ai/sdk";

const app = express();

// Capture raw bytes first so malformed MacroDroid JSON doesn't crash express.json()
app.use(
  express.raw({
    type: "*/*",
    limit: "1mb",
  })
);

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "0.0.0.0";
const RULES_PATH = "./business-rules.md";
const COOLDOWN_MS = 3_000;
const MAX_CACHE_ENTRIES = 5_000;

const anthropic = new Anthropic({
  timeout: 20_000, // 20s per attempt (SDK default is 10m)
  maxRetries: 2,
});

const MY_NUMBERS = new Set(["+14052233595", "4052233595"]);
const recentReplies = new Map(); // sender -> last timestamp (ms)
const inFlight = new Set(); // sender currently waiting on Claude

let cachedRules =
  "Reply concisely in plain text under 300 characters. No markdown or links.";
let cachedRulesMtime = 0;

function ts() {
  return new Date().toISOString();
}

function normalizePhone(raw = "") {
  const cleaned = String(raw).replace(/[^\d+]/g, "").trim();
  const digits = cleaned.replace(/\D/g, "");
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return cleaned.startsWith("+") ? cleaned : digits;
}

function parseSmsPayload(rawBody) {
  const text = Buffer.isBuffer(rawBody)
    ? rawBody.toString("utf8").trim()
    : String(rawBody || "").trim();

  if (!text) return { data: {}, method: "empty" };

  // 1. Standard JSON
  try {
    return { data: JSON.parse(text), method: "json" };
  } catch {}

  // 2. Fix unquoted "body:" key from MacroDroid (e.g. {"from":"+1...",body:"hi"})
  const normalizedKeys = text.replace(/([{,]\s*)([A-Za-z0-9_]+)\s*:/g, '$1"$2":');
  try {
    return { data: JSON.parse(normalizedKeys), method: "normalized_json" };
  } catch {}

  // 3. Last-resort regex extraction for SMS bodies with raw quotes/newlines
  const fromMatch = text.match(/["']?from["']?\s*:\s*["']?([^"',}]+)["']?/i);
  const bodyMatch = text.match(/["']?body["']?\s*:\s*"([\s\S]*)"\s*\}\s*$/i);
  if (fromMatch || bodyMatch) {
    return {
      data: {
        from: fromMatch?.[1]?.trim() || "",
        body: bodyMatch?.[1]?.replace(/\\"/g, '"') || "",
      },
      method: "regex",
    };
  }

  // 4. URL-encoded fallback
  if (text.includes("=") && !text.startsWith("{")) {
    const params = new URLSearchParams(text);
    return {
      data: {
        from: params.get("from") || params.get("sender") || "",
        body: params.get("body") || params.get("message") || "",
      },
      method: "urlencoded",
    };
  }

  return { data: { body: text }, method: "raw_text" };
}

async function getBusinessRules() {
  try {
    const stat = await fs.stat(RULES_PATH);
    if (stat.mtimeMs !== cachedRulesMtime) {
      const content = (await fs.readFile(RULES_PATH, "utf8")).trim();
      if (content) cachedRules = content;
      cachedRulesMtime = stat.mtimeMs;
      console.log(`[${ts()}] [RULES] Loaded ${RULES_PATH} (${cachedRules.length} chars)`);
    }
  } catch {
    console.warn(`[${ts()}] [RULES] Could not read ${RULES_PATH}, using fallback/cache`);
  }
  return cachedRules;
}

function pruneRecentReplies(now) {
  if (recentReplies.size < MAX_CACHE_ENTRIES) return;
  for (const [key, timestamp] of recentReplies) {
    if (now - timestamp > COOLDOWN_MS * 10) recentReplies.delete(key);
  }
}

app.get("/health", (_req, res) => {
  res.status(200).send("OK");
});

app.post("/sms", async (req, res) => {
  const reqId = Math.random().toString(36).slice(2, 8);
  const startedAt = Date.now();
  const rawText = Buffer.isBuffer(req.body)
    ? req.body.toString("utf8")
    : String(req.body || "");

  const { data: payload, method: parseMethod } = parseSmsPayload(req.body);
  const sender = normalizePhone(payload.from || payload.sender || "");
  const incomingText = String(payload.body || payload.message || "").trim();
  const digitsOnly = sender.replace(/\D/g, "");

  console.log(
    `[${ts()}] [${reqId}] IN | parse=${parseMethod} sender="${sender || "none"}" text="${incomingText.slice(0, 80)}" rawLen=${rawText.length}`
  );

  const now = Date.now();
  const lastSent = recentReplies.get(sender) || 0;
  const elapsedSinceLast = lastSent ? now - lastSent : null;

  const skipReason = !digitsOnly
    ? "no_sender"
    : /^\d{5,6}$/.test(digitsOnly)
    ? "short_code"
    : !incomingText
    ? "empty_body"
    : MY_NUMBERS.has(sender) || MY_NUMBERS.has(digitsOnly)
    ? "self_number"
    : inFlight.has(sender)
    ? "in_flight"
    : lastSent && elapsedSinceLast < COOLDOWN_MS
    ? `cooldown_${elapsedSinceLast}ms`
    : null;

  if (skipReason) {
    console.warn(
      `[${ts()}] [${reqId}] SKIP 204 | reason=${skipReason} | raw="${rawText.replace(/\s+/g, " ").slice(0, 200)}"`
    );
    return res.status(204).send();
  }

  inFlight.add(sender);
  try {
    const rules = await getBusinessRules();
    const response = await anthropic.messages.create({
      model: "claude-haiku-5-5",
      max_tokens: 350,
      system: rules,
      messages: [{ role: "user", content: incomingText }],
    });

    const reply =
      response.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join(" ")
        .trim()
        .slice(0, 1500) || "";

    if (!reply) {
      console.warn(
        `[${ts()}] [${reqId}] SKIP 204 | reason=empty_claude_reply | stop=${response.stop_reason}`
      );
      return res.status(204).send();
    }

    const finishedAt = Date.now();
    recentReplies.set(sender, finishedAt);
    pruneRecentReplies(finishedAt);

    console.log(
      `[${ts()}] [${reqId}] OK 200 | ${finishedAt - startedAt}ms | From ${sender}: "${incomingText}" -> Reply: "${reply}"`
    );

    return res.status(200).type("text/plain").send(reply);
  } catch (err) {
    console.error(
      `[${ts()}] [${reqId}] ERR 500 | ${Date.now() - startedAt}ms | sender=${sender}`,
      err?.message || err
    );
    return res.status(500).send("");
  } finally {
    inFlight.delete(sender);
  }
});

const server = app.listen(PORT, HOST, () => {
  console.log(`[${ts()}] Listening on http://${HOST}:${PORT}`);
});

process.on("unhandledRejection", (err) => {
  console.error(`[${ts()}] Unhandled rejection:`, err);
});
process.on("uncaughtException", (err) => {
  console.error(`[${ts()}] Uncaught exception:`, err);
});
process.on("SIGTERM", () => server.close(() => process.exit(0)));
process.on("SIGINT", () => server.close(() => process.exit(0)));
