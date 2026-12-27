import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";
import express from "express";
import Anthropic from "@anthropic-ai/sdk";

const app = express();

// Trust ngrok / DigitalOcean reverse proxies so X-Forwarded-* headers are honored
app.set("trust proxy", 1);

// Capture raw bytes first so malformed MacroDroid JSON doesn't crash express.json()
app.use(
  express.raw({
    type: "*/*",
    limit: "1mb",
  })
);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "0.0.0.0";
const BUSINESSES_PATH = path.resolve(
  __dirname,
  process.env.BUSINESSES_PATH || "./businesses.json"
);
const RULES_DIR = path.resolve(__dirname, process.env.RULES_DIR || "./rules");
const LEGACY_RULES_PATH = path.resolve(
  __dirname,
  process.env.LEGACY_RULES_PATH || "./business-rules.md"
);
const COOLDOWN_MS = 15_000;
const MAX_CACHE_ENTRIES = 5_000;

// In-memory conversation TTL settings (defaults: 2 hours TTL, last 12 messages / 6 turns)
const CONVERSATION_TTL_MS = Number(
  process.env.CONVERSATION_TTL_MS || 2 * 60 * 60 * 1000
);
const MAX_HISTORY_MESSAGES = Number(process.env.MAX_HISTORY_MESSAGES || 12);
const MAX_CONVERSATION_THREADS = Number(
  process.env.MAX_CONVERSATION_THREADS || MAX_CACHE_ENTRIES
);

const anthropic = new Anthropic({
  timeout: 20_000, // 20s per attempt (SDK default is 10m)
  maxRetries: 2,
});

const DEFAULT_RULES =
  "Reply concisely in plain text under 300 characters. No markdown or links.";

let cachedBusinessesMtime = -1;
let businessStore = { byId: new Map(), byPhone: new Map(), list: [] };
const rulesCache = new Map(); // resolvedPath -> { content, mtimeMs }
const recentReplies = new Map(); // "businessId:channel:sender" -> last timestamp (ms)
const conversationHistory = new Map(); // stateKey -> { expiresAt: number, messages: Array<{ role: "user" | "assistant", content: string }> }
const inFlight = new Set(); // "businessId:channel:sender" currently waiting on Claude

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

function normalizePhoneId(raw = "") {
  const str = String(raw).trim().toLowerCase();
  const digits = str.replace(/\D/g, "");
  if (digits.length === 10) return `1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return digits;
  if (digits) return digits;
  return str.replace(/[^a-z0-9_-]/g, "");
}

function digitsToE164(digits = "") {
  const d = String(digits).replace(/\D/g, "");
  if (d.length === 10) return `+1${d}`;
  if (d.length === 11 && d.startsWith("1")) return `+${d}`;
  return d ? `+${d}` : "";
}

function buildBusinessStore(rawConfig = {}) {
  const byId = new Map();
  const byPhone = new Map();
  const list = [];

  for (const [rawKey, cfg] of Object.entries(rawConfig)) {
    if (!cfg || typeof cfg !== "object") continue;

    const id = normalizePhoneId(rawKey || cfg.phone);
    if (!id) continue;

    const phone = normalizePhone(cfg.phone || digitsToE164(id));
    const selfSet = new Set(
      [id, phone, ...(cfg.selfNumbers || [])]
        .map(normalizePhone)
        .filter(Boolean)
    );

    const record = {
      id,
      name: String(cfg.name || id).trim(),
      phone: phone || id,
      simSlot: cfg.simSlot ?? null,
      selfNumbers: selfSet,
      rulesFile: cfg.rulesFile
        ? path.resolve(__dirname, cfg.rulesFile)
        : path.join(RULES_DIR, `${id}.md`),
      inlineRules: typeof cfg.rules === "string" ? cfg.rules.trim() : "",
      model: cfg.model || "claude-haiku-5-5",
      maxTokens: Number(cfg.maxTokens || 350),
      allowLegacyFallback: Boolean(cfg.allowLegacyFallback),
      enabled: cfg.enabled !== false, // Defaults to true unless explicitly false
    };

    list.push(record);
    byId.set(id, record);

    const idDigits = id.replace(/\D/g, "");
    if (idDigits) byId.set(idDigits, record);

    if (phone) {
      byPhone.set(phone, record);
      byPhone.set(phone.replace(/\D/g, ""), record);
    }
    for (const num of selfSet) {
      byPhone.set(num, record);
      byPhone.set(num.replace(/\D/g, ""), record);
    }
  }

  return { byId, byPhone, list };
}

async function getBusinessStore() {
  try {
    const stat = await fs.stat(BUSINESSES_PATH);
    if (stat.mtimeMs !== cachedBusinessesMtime) {
      const parsed = JSON.parse(await fs.readFile(BUSINESSES_PATH, "utf8"));
      businessStore = buildBusinessStore(parsed);
      cachedBusinessesMtime = stat.mtimeMs;
      console.log(
        `[${ts()}] [BUSINESSES] Loaded ${BUSINESSES_PATH} (${businessStore.list.length} businesses, ${businessStore.list.filter((b) => b.enabled).length} enabled)`
      );
    }
  } catch (err) {
    if (businessStore.list.length === 0) {
      console.warn(
        `[${ts()}] [BUSINESSES] Could not load ${BUSINESSES_PATH}: ${err?.message || err}`
      );
    }
  }
  return businessStore;
}

function resolveBusiness(paramId, payload, store) {
  const idCandidates = [
    paramId,
    payload.phoneId,
    payload.businessId,
    payload.lineId,
  ]
    .map(normalizePhoneId)
    .filter(Boolean);

  for (const id of idCandidates) {
    if (store.byId.has(id)) {
      const record = store.byId.get(id);
      if (record.enabled) {
        return { business: record, matched: true };
      }
    }
  }

  const rawPhone =
    payload.to || payload.line || payload.recipient || payload.deviceNumber || "";
  const normPhone = normalizePhone(rawPhone);
  const digits = normPhone.replace(/\D/g, "");

  if (store.byPhone.has(normPhone)) {
    const record = store.byPhone.get(normPhone);
    if (record.enabled) {
      return { business: record, matched: true };
    }
  }
  if (store.byPhone.has(digits)) {
    const record = store.byPhone.get(digits);
    if (record.enabled) {
      return { business: record, matched: true };
    }
  }

  return {
    business: null,
    matched: false,
    requestedId: idCandidates[0] || digits || "unknown",
  };
}

function parseInboundPayload(rawBody) {
  const text = Buffer.isBuffer(rawBody)
    ? rawBody.toString("utf8").trim()
    : String(rawBody || "").trim();

  if (!text) return { data: {}, method: "empty" };

  // 1. Standard JSON
  try {
    return { data: JSON.parse(text), method: "json" };
  } catch {}

  // 2. Fix unquoted keys from MacroDroid (e.g. {"from":"+1...",body:"hi"})
  const normalizedKeys = text.replace(/([{,]\s*)([A-Za-z0-9_]+)\s*:/g, '$1"$2":');
  try {
    return { data: JSON.parse(normalizedKeys), method: "normalized_json" };
  } catch {}

  // 3. Last-resort regex extraction for bodies with raw quotes/newlines
  const fromMatch = text.match(
    /["']?(?:from|sender|phone|msisdn)["']?\s*:\s*["']?([^"',}]+)["']?/i
  );
  const bodyMatch = text.match(
    /["']?(?:body|message|text|content)["']?\s*:\s*"([\s\S]*)"\s*[,}]/i
  );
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
        from:
          params.get("from") ||
          params.get("sender") ||
          params.get("phone") ||
          params.get("msisdn") ||
          "",
        to:
          params.get("to") ||
          params.get("line") ||
          params.get("recipient") ||
          "",
        phoneId: params.get("phoneId") || params.get("businessId") || "",
        deviceId: params.get("deviceId") || "",
        body:
          params.get("body") ||
          params.get("message") ||
          params.get("text") ||
          "",
      },
      method: "urlencoded",
    };
  }

  return { data: { body: text }, method: "raw_text" };
}

function extractSender(payload = {}) {
  const rawSender =
    payload.from ||
    payload.sender ||
    payload.phone ||
    payload.msisdn ||
    payload.address ||
    payload.contactNumber ||
    payload.threadId ||
    "";
  return normalizePhone(rawSender);
}

function extractMessageText(payload = {}) {
  const rawText =
    payload.body ??
    payload.message ??
    payload.text ??
    payload.content ??
    payload.notificationText ??
    "";
  return String(rawText).trim();
}

async function readCachedFile(filePath) {
  const stat = await fs.stat(filePath);
  const cached = rulesCache.get(filePath);
  if (!cached || stat.mtimeMs !== cached.mtimeMs) {
    const content = (await fs.readFile(filePath, "utf8")).trim();
    rulesCache.set(filePath, { content, mtimeMs: stat.mtimeMs });
    console.log(`[${ts()}] [RULES] Loaded ${filePath} (${content.length} chars)`);
  }
  return rulesCache.get(filePath)?.content || "";
}

async function getBusinessRules(business) {
  try {
    const fileRules = await readCachedFile(business.rulesFile);
    if (fileRules) return fileRules;
  } catch {}

  if (business.inlineRules) return business.inlineRules;

  if (business.allowLegacyFallback) {
    try {
      const legacyRules = await readCachedFile(LEGACY_RULES_PATH);
      if (legacyRules) return legacyRules;
    } catch {}
    return DEFAULT_RULES;
  }

  return null;
}

async function handleVapiEndOfCall(req, res) {
  const reqId = Math.random().toString(36).slice(2, 8);
  const rawText = Buffer.isBuffer(req.body)
    ? req.body.toString("utf8").trim()
    : String(req.body || "").trim();

  let payload;
  try {
    payload = JSON.parse(rawText);
  } catch {
    console.warn(`[${ts()}] [${reqId}] VAPI 400 invalid JSON`);
    return res.status(400).json({ error: "Invalid JSON" });
  }

  const msg = payload.message || payload;
  const eventType = msg.type || "unknown";

  // Ignore everything except closed-call reports
  if (eventType !== "end-of-call-report") {
    return res.status(200).json({ ok: true, ignored: eventType });
  }

  const call = msg.call || {};
  const conversation = {
    callId: call.id || msg.callId || null,
    endedAt: msg.endedAt || call.endedAt || ts(),
    endedReason: msg.endedReason || "",
    customerPhone: normalizePhone(
      msg.customer?.number || call.customer?.number || ""
    ),
    transcript: msg.transcript || msg.artifact?.transcript || "",
    messages: msg.messages || msg.artifact?.messages || [],
  };

  console.log(
    `[${ts()}] [${reqId}] VAPI END-OF-CALL | callId=${conversation.callId} from=${conversation.customerPhone} reason=${conversation.endedReason}`
  );
  console.log(conversation.transcript);

  // Optional: append to a local file so you keep every closed conversation
  const logPath = path.resolve(__dirname, "./vapi-conversations.jsonl");
  try {
    await fs.appendFile(logPath, `${JSON.stringify(conversation)}\n`, "utf8");
  } catch (err) {
    console.error(`[${ts()}] [${reqId}] Failed to save Vapi conversation:`, err);
  }

  return res.status(200).json({ ok: true, callId: conversation.callId });
}

function pruneRecentReplies(now) {
  if (recentReplies.size < MAX_CACHE_ENTRIES) return;
  for (const [key, timestamp] of recentReplies) {
    if (now - timestamp > COOLDOWN_MS * 10) recentReplies.delete(key);
  }
}

function pruneConversationHistory(now = Date.now()) {
  for (const [key, entry] of conversationHistory) {
    if (!entry || entry.expiresAt <= now) {
      conversationHistory.delete(key);
    }
  }

  // Evict oldest-expiring entries if we still exceed the thread cap
  if (conversationHistory.size > MAX_CONVERSATION_THREADS) {
    const overflow = conversationHistory.size - MAX_CONVERSATION_THREADS;
    const oldestKeys = [...conversationHistory.entries()]
      .sort((a, b) => a[1].expiresAt - b[1].expiresAt)
      .slice(0, overflow)
      .map(([key]) => key);
    for (const key of oldestKeys) {
      conversationHistory.delete(key);
    }
  }
}

function getConversationMessages(key, now = Date.now()) {
  const entry = conversationHistory.get(key);
  if (!entry) return [];
  if (entry.expiresAt <= now) {
    conversationHistory.delete(key);
    return [];
  }
  return entry.messages.map((m) => ({ ...m }));
}

function appendConversationTurn(key, userText, assistantText, now = Date.now()) {
  const existing = getConversationMessages(key, now);
  const next = [
    ...existing,
    { role: "user", content: userText },
    { role: "assistant", content: assistantText },
  ];

  // Keep the most recent MAX_HISTORY_MESSAGES entries, ensuring the slice starts on "user"
  let trimmed = next.slice(-Math.max(2, MAX_HISTORY_MESSAGES));
  while (trimmed.length > 0 && trimmed[0].role !== "user") {
    trimmed.shift();
  }

  // Collapse accidental consecutive same-role entries just in case
  const normalized = [];
  for (const turn of trimmed) {
    const prev = normalized[normalized.length - 1];
    if (prev && prev.role === turn.role) {
      prev.content = `${prev.content}\n${turn.content}`;
    } else {
      normalized.push({ role: turn.role, content: turn.content });
    }
  }

  conversationHistory.set(key, {
    expiresAt: now + CONVERSATION_TTL_MS,
    messages: normalized,
  });
  pruneConversationHistory(now);
}

async function handleInbound(defaultChannel, req, res) {
  const reqId = Math.random().toString(36).slice(2, 8);
  const startedAt = Date.now();
  const rawText = Buffer.isBuffer(req.body)
    ? req.body.toString("utf8")
    : String(req.body || "");

  const { data: payload, method: parseMethod } = parseInboundPayload(req.body);
  const store = await getBusinessStore();
  const resolved = resolveBusiness(req.params?.phoneId, payload, store);

  if (!resolved.matched || !resolved.business) {
    console.warn(
      `[${ts()}] [${reqId}] 404 UNKNOWN OR DISABLED BUSINESS requested="${resolved.requestedId}"`
    );
    return res.status(404).type("text/plain").send("Unknown business/phone ID");
  }

  const business = resolved.business;
  const rules = await getBusinessRules(business);
  if (!rules) {
    console.error(
      `[${ts()}] [${reqId}] 422 MISSING RULES phoneId=${business.id} file=${business.rulesFile}`
    );
    return res
      .status(422)
      .type("text/plain")
      .send(`No business rules configured for ${business.id}`);
  }

  const channel = String(payload.channel || defaultChannel || "sms")
    .trim()
    .toLowerCase();
  const sender = extractSender(payload);
  const incomingText = extractMessageText(payload);
  const digitsOnly = sender.replace(/\D/g, "");
  const deviceId = String(payload.deviceId || "").trim() || "unknown";
  const stateKey = `${business.id}:${channel}:${sender || "unknown"}`;

  console.log(
    `[${ts()}] [${reqId}] IN (${channel}) | phoneId=${business.id} company="${business.name}" device=${deviceId} parse=${parseMethod} sender="${sender || "none"}" text="${incomingText.slice(0, 80)}" rawLen=${rawText.length}`
  );

  const now = Date.now();
  const lastSent = recentReplies.get(stateKey) || 0;
  const elapsedSinceLast = lastSent ? now - lastSent : null;
  const isSelf =
    business.selfNumbers.has(sender) || business.selfNumbers.has(digitsOnly);

  const skipReason = !digitsOnly
    ? "no_sender"
    : /^\d{5,6}$/.test(digitsOnly)
    ? "short_code"
    : !incomingText
    ? "empty_body"
    : isSelf
    ? "self_number"
    : inFlight.has(stateKey)
    ? "in_flight"
    : lastSent && elapsedSinceLast < COOLDOWN_MS
    ? `cooldown_${elapsedSinceLast}ms`
    : null;

  if (skipReason) {
    console.warn(
      `[${ts()}] [${reqId}] SKIP 204 (${channel}) | phoneId=${business.id} reason=${skipReason} | raw="${rawText.replace(/\s+/g, " ").slice(0, 200)}"`
    );
    return res.status(204).send();
  }

  inFlight.add(stateKey);
  try {
    const priorMessages = getConversationMessages(stateKey, now);
    const messagesForClaude = [
      ...priorMessages,
      { role: "user", content: incomingText },
    ];

    const response = await anthropic.messages.create({
      model: business.model,
      max_tokens: business.maxTokens,
      system: [
        `You are the automated assistant for ${business.name} (line: ${business.phone}, phoneId: ${business.id}).`,
        `Follow ONLY the business rules below for ${business.name}.`,
        `Channel: ${channel.toUpperCase()}.`,
        "",
        rules,
      ].join("\n"),
      messages: messagesForClaude,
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
        `[${ts()}] [${reqId}] SKIP 204 (${channel}) | phoneId=${business.id} reason=empty_claude_reply | stop=${response.stop_reason}`
      );
      return res.status(204).send();
    }

    const finishedAt = Date.now();
    appendConversationTurn(stateKey, incomingText, reply, finishedAt);
    recentReplies.set(stateKey, finishedAt);
    pruneRecentReplies(finishedAt);

    console.log(
      `[${ts()}] [${reqId}] OK 200 (${channel}) | phoneId=${business.id} device=${deviceId} hist=${priorMessages.length / 2 + 1}turns ${finishedAt - startedAt}ms | From ${sender}: "${incomingText}" -> Reply: "${reply}"`
    );

    res.set("X-Reply-Id", reqId);
    res.set("X-Business-Id", business.id);
    res.set("X-Reply-Line", business.phone);
    if (business.simSlot != null) {
      res.set("X-Reply-Sim-Slot", String(business.simSlot));
    }

    return res.status(200).type("text/plain").send(reply);
  } catch (err) {
    console.error(
      `[${ts()}] [${reqId}] ERR 500 (${channel}) | phoneId=${business.id} ${Date.now() - startedAt}ms | sender=${sender}`,
      err?.message || err
    );
    return res.status(500).send("");
  } finally {
    inFlight.delete(stateKey);
  }
}

app.get("/", (_req, res) => {
  res.status(200).send("SMS/RCS bridge is running");
});

app.get("/health", (_req, res) => {
  res.status(200).send("OK");
});

app.get("/businesses", async (_req, res) => {
  const store = await getBusinessStore();
  res.json(
    store.list
      .filter((b) => b.enabled) // Only return active, reachable businesses
      .map((b) => ({
        phoneId: b.id,
        name: b.name,
        phone: b.phone,
        simSlot: b.simSlot,
        rulesFile: b.rulesFile,
        smsEndpoint: `/sms/${b.id}`,
        rcsEndpoint: `/rcs/${b.id}`,
      }))
  );
});

app.post("/sms", (req, res) => handleInbound("sms", req, res));
app.post("/sms/:phoneId", (req, res) => handleInbound("sms", req, res));
app.post("/rcs", (req, res) => handleInbound("rcs", req, res));
app.post("/rcs/:phoneId", (req, res) => handleInbound("rcs", req, res));
app.post("/vapi/webhook", (req, res) => handleVapiEndOfCall(req, res));
app.post("/vapi/webhook/:phoneId", (req, res) => handleVapiEndOfCall(req, res));

const pruneTimer = setInterval(() => {
  pruneConversationHistory(Date.now());
}, Math.min(CONVERSATION_TTL_MS, 5 * 60 * 1000));
pruneTimer.unref();

const server = app.listen(PORT, HOST, async () => {
  console.log(
    `[${ts()}] Listening on http://${HOST}:${PORT} (memory TTL=${CONVERSATION_TTL_MS}ms, maxMsgs=${MAX_HISTORY_MESSAGES})`
  );
  const store = await getBusinessStore();
  for (const b of store.list) {
    if (b.enabled) {
      console.log(
        `[${ts()}] [ENDPOINT] ${b.name} -> http://127.0.0.1:${PORT}/rcs/${b.id} | /sms/${b.id} (rules: ${b.rulesFile})`
      );
    } else {
      console.log(
        `[${ts()}] [DISABLED] ${b.name} (phoneId: ${b.id}) - Endpoints inactive`
      );
    }
  }
});

server.on("error", (err) => {
  if (err?.code === "EADDRINUSE") {
    console.error(
      `[${ts()}] Port ${PORT} is already in use. Stop the existing Node process first.`
    );
    process.exit(1);
  }
  console.error(`[${ts()}] Server error:`, err);
});

process.on("unhandledRejection", (err) => {
  console.error(`[${ts()}] Unhandled rejection:`, err);
});
process.on("uncaughtException", (err) => {
  console.error(`[${ts()}] Uncaught exception:`, err);
});
process.on("SIGTERM", () => server.close(() => process.exit(0)));
process.on("SIGINT", () => server.close(() => process.exit(0)));
