import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import { GoogleGenAI, ThinkingLevel } from "@google/genai";
import Tesseract from "tesseract.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const envPath = path.join(__dirname, ".env");
dotenv.config({ path: envPath });

const app = express();
const isVercel = Boolean(process.env.VERCEL);
const port = Number(process.env.PORT || 3037);
let currentApiKey = (process.env.GEMINI_API_KEY || "").trim();
let backupApiKey = (process.env.GEMINI_API_KEY_2 || "").trim();
let currentModelName = (process.env.GEMINI_MODEL || "gemini-4-hydrogen").trim();
const strictPrimary = /^(1|true|yes)$/i.test((process.env.GEMINI_STRICT_PRIMARY || "").trim());

const THINKING_LEVEL_MAP = {
  MINIMAL: ThinkingLevel.MINIMAL,
  LOW: ThinkingLevel.LOW,
  MEDIUM: ThinkingLevel.MEDIUM,
  HIGH: ThinkingLevel.HIGH,
  XHIGH: "XHIGH"
};
const rawThinkingLevel = (process.env.GEMINI_THINKING_LEVEL || "LOW").trim().toUpperCase();
const configuredThinkingLevel = THINKING_LEVEL_MAP[rawThinkingLevel] || ThinkingLevel.LOW;

if ((!currentApiKey || currentApiKey.includes("PASTE_YOUR")) && (!backupApiKey || backupApiKey.includes("PASTE_YOUR")) && !(process.env.GEMINI_API_KEYS || "").trim() && !isVercel) {
  console.warn("Warning: GEMINI_API_KEY is missing in server/.env. Configure it via .env or Server Settings.");
}

const allowedOrigins = new Set([
  `http://127.0.0.1:${port}`,
  `http://localhost:${port}`,
  ...(process.env.VERCEL_URL ? [`https://${process.env.VERCEL_URL}`] : []),
  ...(process.env.VERCEL_PROJECT_PRODUCTION_URL ? [`https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`] : [])
]);

app.use(cors({
  origin(origin, callback) {
    if (
      !origin ||
      origin.startsWith("chrome-extension://") ||
      allowedOrigins.has(origin) ||
      /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)
    ) {
      return callback(null, true);
    }
    return callback(new Error("Origin not allowed"));
  }
}));
app.use(express.json({ limit: "10mb" }));

function isValidApiKey(key) {
  return Boolean(key && key.length >= 10 && !key.includes("PASTE_YOUR") && !/[\r\n]/.test(key));
}

function createGenAIClient(apiKey) {
  if (!isValidApiKey(apiKey)) return null;
  return new GoogleGenAI({ apiKey });
}

function collectExtraEnvKeys() {
  const keys = [];
  const listRaw = (process.env.GEMINI_API_KEYS || "").trim();
  if (listRaw) {
    for (const part of listRaw.split(/[\r\n,;]+/)) {
      const k = part.trim();
      if (isValidApiKey(k)) keys.push(k);
    }
  }
  const numbered = Object.keys(process.env)
    .map((name) => {
      const m = name.match(/^GEMINI_API_KEY_(\d+)$/);
      return m ? { num: Number(m[1]), key: (process.env[name] || "").trim() } : null;
    })
    .filter((entry) => entry && entry.num >= 3 && isValidApiKey(entry.key))
    .sort((a, b) => a.num - b.num);
  for (const entry of numbered) keys.push(entry.key);
  return keys;
}

function buildApiClients() {
  const ordered = [currentApiKey, backupApiKey, ...collectExtraEnvKeys()].filter(isValidApiKey);
  const seen = new Set();
  const entries = [];
  for (const key of ordered) {
    if (seen.has(key)) continue;
    seen.add(key);
    const client = createGenAIClient(key);
    if (client) {
      const idx = entries.length + 1;
      entries.push({ id: `key-${idx}`, label: `Key ${idx}`, apiKey: key, masked: maskApiKey(key), client });
    }
  }
  return entries;
}

let apiClients = buildApiClients();

async function runLocalOcr(imageBuffer) {
  const { data } = await Tesseract.recognize(imageBuffer, "eng", { cachePath: __dirname });
  return (data.text || "").trim();
}

const DEFAULT_FALLBACK_MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-2.5-flash",
  "gemini-3.1-flash-lite",
  "gemini-4-hydrogen",
  "gemini-3-flash-preview",
  "gemini-flash-latest"
];

const HTTP_OPTIONS = {
  timeout: 10000,
  retryOptions: { attempts: 1 }
};
const WAVE_ABORT_TIMEOUT_MS = 11000;
const modelCooldowns = new Map();
const keyCooldowns = new Map();
let lastHealthyModel = "";
let lastHealthyKeyId = "";

function getCandidateModels() {
  return [currentModelName, ...DEFAULT_FALLBACK_MODELS]
    .filter((name, index, arr) => name && arr.indexOf(name) === index);
}

function isQuotaError(error) {
  const status = Number(error?.status || error?.statusCode || 0);
  const msg = String(error?.message || "");
  return status === 429 || /429|resource_exhausted|quota|rate.?limit/i.test(msg);
}

function parseRetryDelayMs(error, fallbackMs = 60 * 1000) {
  const msg = String(error?.message || "");
  const delayMatch = msg.match(/"retryDelay"\s*:\s*"(\d+)s"|retry in (\d+)/i);
  const secs = Number(delayMatch?.[1] || delayMatch?.[2] || Math.round(fallbackMs / 1000));
  return Math.min(15 * 60 * 1000, Math.max(30 * 1000, secs * 1000));
}

function recordModelFailure(keyId, modelName, error) {
  const msg = String(error?.message || "");
  if (/superseded by faster model/i.test(msg)) return;
  const status = Number(error?.status || error?.statusCode || 0);
  const now = Date.now();
  const cooldownKey = `${keyId}:${modelName}`;

  if (status === 404 || /404|not found|no longer available/i.test(msg)) {
    modelCooldowns.set(cooldownKey, now + 30 * 60 * 1000);
    return;
  }
  if (isQuotaError(error)) {
    modelCooldowns.set(cooldownKey, now + parseRetryDelayMs(error, 60 * 1000));
    return;
  }
  if (status === 503 || status === 504 || status === 408 || /503|504|deadline|timed out|timeout|unavailable/i.test(msg)) {
    modelCooldowns.set(cooldownKey, now + 90 * 1000);
  }
}

function getActiveCandidateModels(keyId) {
  const all = getCandidateModels();
  const now = Date.now();
  const healthy = all.filter((m) => (modelCooldowns.get(`${keyId}:${m}`) || 0) <= now);
  const pool = healthy.length
    ? healthy
    : [...all].sort((a, b) => (modelCooldowns.get(`${keyId}:${a}`) || 0) - (modelCooldowns.get(`${keyId}:${b}`) || 0));

  if (!strictPrimary && lastHealthyModel && pool.includes(lastHealthyModel)) {
    return [lastHealthyModel, ...pool.filter((m) => m !== lastHealthyModel)];
  }
  return pool;
}

function getOrderedApiClients() {
  const now = Date.now();
  const healthy = apiClients.filter((c) => (keyCooldowns.get(c.id) || 0) <= now);
  const cooling = apiClients
    .filter((c) => (keyCooldowns.get(c.id) || 0) > now)
    .sort((a, b) => (keyCooldowns.get(a.id) || 0) - (keyCooldowns.get(b.id) || 0));
  const ordered = [...healthy, ...cooling];
  if (lastHealthyKeyId && healthy.some((c) => c.id === lastHealthyKeyId)) {
    const active = healthy.find((c) => c.id === lastHealthyKeyId);
    return [active, ...ordered.filter((c) => c.id !== lastHealthyKeyId)];
  }
  return ordered;
}

function getThinkingConfig(modelName) {
  if (/^gemini-4-/i.test(modelName)) {
    return { thinkingLevel: configuredThinkingLevel };
  }
  if (/^gemini-3-flash/i.test(modelName)) {
    return { thinkingLevel: ThinkingLevel.MINIMAL };
  }
  if (/^gemini-2\.5-flash/i.test(modelName)) {
    return { thinkingBudget: 0 };
  }
  return undefined;
}

function isAuthError(error) {
  const status = Number(error?.status || error?.statusCode || 0);
  const msg = String(error?.message || "");
  return status === 401 || status === 403 || /api key|unauthenticated|permission denied/i.test(msg);
}

function isRetryableModelError(error) {
  if (isAuthError(error)) return false;
  const status = Number(error?.status || error?.statusCode || 0);
  if ([404, 408, 429, 500, 502, 503, 504].includes(status)) return true;
  const msg = String(error?.message || "");
  return /404|408|429|500|502|503|504|not found|no longer available|service unavailable|high demand|quota|resource exhausted|rate.?limit|timeout|timed out|deadline|abort|econnreset|etimedout|enotfound|econnrefused|fetch failed|network|unreadable|empty response/i.test(msg);
}

function maskApiKey(key) {
  if (!key) return "";
  if (key.length <= 8) return "••••";
  return `${key.slice(0, 4)}••••${key.slice(-4)}`;
}

function persistEnvUpdates(updates) {
  const content = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";
  const lines = content ? content.split(/\r?\n/) : [];
  for (const [key, value] of Object.entries(updates)) {
    if (value === undefined) continue;
    const prefix = `${key}=`;
    const idx = lines.findIndex((line) => line.startsWith(prefix));
    if (value === null) {
      if (idx >= 0) lines.splice(idx, 1);
      continue;
    }
    const entry = `${key}=${value}`;
    if (idx >= 0) lines[idx] = entry;
    else lines.push(entry);
  }
  const normalized = lines.filter((line, idx, arr) => !(idx === arr.length - 1 && line === "")).join("\n") + "\n";
  fs.writeFileSync(envPath, normalized, "utf8");
}

async function callCandidateModel(clientEntry, candidate, contents, baseConfig, signal, validateText) {
  const thinkingConfig = getThinkingConfig(candidate);
  const config = {
    ...baseConfig,
    abortSignal: signal,
    httpOptions: HTTP_OPTIONS,
    ...(thinkingConfig ? { thinkingConfig } : {})
  };
  const response = await clientEntry.client.models.generateContent({
    model: candidate,
    contents,
    config
  });
  const text = typeof response?.text === "string" ? response.text.trim() : "";
  if (!text) {
    const emptyErr = new Error(`Model ${candidate} returned an empty response.`);
    emptyErr.statusCode = 502;
    throw emptyErr;
  }
  if (typeof validateText === "function" && !validateText(text)) {
    console.warn(`[${clientEntry.label}] Model ${candidate} returned invalid/truncated output: ${text.slice(0, 160)}`);
    const badJsonErr = new Error("Gemini returned an unreadable answer. Press Retry to try again.");
    badJsonErr.statusCode = 502;
    throw badJsonErr;
  }
  return { response, text, model: candidate, keyLabel: clientEntry.label };
}

async function runWaveRace(clientEntry, candidates, contents, baseConfig, validateText) {
  if (candidates.length === 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("Model request timed out")), WAVE_ABORT_TIMEOUT_MS);
    try {
      const res = await callCandidateModel(clientEntry, candidates[0], contents, baseConfig, controller.signal, validateText);
      lastHealthyModel = candidates[0];
      lastHealthyKeyId = clientEntry.id;
      modelCooldowns.delete(`${clientEntry.id}:${candidates[0]}`);
      keyCooldowns.delete(clientEntry.id);
      return res;
    } catch (err) {
      recordModelFailure(clientEntry.id, candidates[0], err);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  const controllers = candidates.map(() => new AbortController());
  const timers = controllers.map((c) =>
    setTimeout(() => c.abort(new Error("Model request timed out")), WAVE_ABORT_TIMEOUT_MS)
  );

  try {
    return await Promise.any(
      candidates.map((candidate, idx) =>
        callCandidateModel(clientEntry, candidate, contents, baseConfig, controllers[idx].signal, validateText).then((res) => {
          lastHealthyModel = candidate;
          lastHealthyKeyId = clientEntry.id;
          modelCooldowns.delete(`${clientEntry.id}:${candidate}`);
          keyCooldowns.delete(clientEntry.id);
          controllers.forEach((ctrl, j) => {
            if (j !== idx) ctrl.abort(new Error("Superseded by faster model response"));
          });
          return res;
        }).catch((err) => {
          recordModelFailure(clientEntry.id, candidate, err);
          console.warn(`[${clientEntry.label}] Model ${candidate} failed (${String(err?.message || "").split("\n")[0]})`);
          throw err;
        })
      )
    );
  } finally {
    timers.forEach((t) => clearTimeout(t));
  }
}

function pickRepresentativeError(errors) {
  const list = Array.isArray(errors) ? errors.filter(Boolean) : [errors].filter(Boolean);
  return (
    list.find((e) => isQuotaError(e)) ||
    list.find((e) => !/abort/i.test(String(e?.message || ""))) ||
    list[0]
  );
}

async function generateWithClient(clientEntry, hasBackupKey, contents, config, validateText) {
  const candidates = getActiveCandidateModels(clientEntry.id);
  const wave1 = strictPrimary ? candidates.slice(0, 1) : candidates.slice(0, 3);
  const wave2 = strictPrimary ? candidates.slice(1) : candidates.slice(3);

  const clientErrors = [];
  let skipWave2 = false;

  try {
    return await runWaveRace(clientEntry, wave1, contents, config, validateText);
  } catch (err) {
    const errors = err instanceof AggregateError ? err.errors : [err];
    clientErrors.push(...errors);
    if (errors.some(isAuthError)) {
      keyCooldowns.set(clientEntry.id, Date.now() + 10 * 60 * 1000);
      skipWave2 = true;
    } else if (hasBackupKey && errors.length > 0 && errors.every(isQuotaError)) {
      // If every wave-1 model hit 429 on this key and a backup key exists, fail over immediately.
      const quotaErr = errors.find(isQuotaError);
      keyCooldowns.set(clientEntry.id, Date.now() + parseRetryDelayMs(quotaErr, 60 * 1000));
      skipWave2 = true;
    } else if (!errors.some(isRetryableModelError)) {
      skipWave2 = true;
    }
  }

  if (!skipWave2 && wave2.length > 0) {
    try {
      return await runWaveRace(clientEntry, wave2, contents, config, validateText);
    } catch (err) {
      const errors = err instanceof AggregateError ? err.errors : [err];
      clientErrors.push(...errors);
      if (errors.some(isAuthError)) {
        keyCooldowns.set(clientEntry.id, Date.now() + 10 * 60 * 1000);
      } else if (errors.some(isQuotaError)) {
        const quotaErr = errors.find(isQuotaError);
        keyCooldowns.set(clientEntry.id, Date.now() + parseRetryDelayMs(quotaErr, 60 * 1000));
      }
    }
  }

  const errWrapper = new Error("Client generation failed");
  errWrapper.clientErrors = clientErrors;
  throw errWrapper;
}

async function generateWithFallback({ contents, config = {}, validateText }) {
  if (!apiClients.length) {
    throw new Error("Missing GEMINI_API_KEY in server environment variables.");
  }

  const orderedClients = getOrderedApiClients();
  const collectedErrors = [];

  for (let i = 0; i < orderedClients.length; i++) {
    const clientEntry = orderedClients[i];
    const hasBackup = i < orderedClients.length - 1;
    try {
      return await generateWithClient(clientEntry, hasBackup, contents, config, validateText);
    } catch (err) {
      const errs = Array.isArray(err?.clientErrors) ? err.clientErrors : [err];
      collectedErrors.push(...errs);
      if (hasBackup) {
        const summary = pickRepresentativeError(errs)?.message || "request failed";
        console.warn(`${clientEntry.label} (${clientEntry.masked}) failed (${String(summary).split("\n")[0]}); failing over to ${orderedClients[i + 1].label}.`);
      }
    }
  }

  const allAuth = collectedErrors.length > 0 && collectedErrors.every(isAuthError);
  if (allAuth) throw collectedErrors[0];
  throw pickRepresentativeError(collectedErrors);
}

function stripCodeFences(rawCode) {
  const s = String(rawCode || "").trim();
  const fenced = s.match(/^```[a-zA-Z0-9_+-]*\r?\n([\s\S]*?)\r?\n?```$/);
  return fenced ? fenced[1].trim() : s;
}

function parseModelJson(rawText) {
  const raw = String(rawText || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    return JSON.parse(raw);
  } catch {
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(raw.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function handleGeminiError(res, error, label = "Request") {
  if (error?.statusCode === 502) return res.status(502).json({ error: error.message });
  const message = String(error?.message || "");
  console.error(`${label} failed:`, message);
  if (/missing gemini_api_key/i.test(message)) {
    return res.status(500).json({ error: "Missing GEMINI_API_KEY in server/.env. Open Server Settings or update .env." });
  }
  if (isAuthError(error)) {
    return res.status(502).json({ error: "Gemini rejected the configured API key(s). Check GEMINI_API_KEY / GEMINI_API_KEY_2 in server/.env and restart the server." });
  }
  if (/503|service unavailable|high demand/i.test(message)) {
    return res.status(503).json({ error: "Gemini is temporarily experiencing high demand. Press Retry in a moment." });
  }
  if (/408|504|timeout|timed out|deadline|abort/i.test(message)) {
    return res.status(504).json({ error: "Gemini took too long to respond. Press Retry in a moment." });
  }
  if (/quota|resource exhausted|429/i.test(message)) {
    return res.status(429).json({ error: "Gemini quota is exhausted or rate-limited across configured key(s). Wait a little, check your Gemini usage, and retry." });
  }
  return res.status(500).json({ error: `${label} failed. Check the local server terminal, internet connection, model configuration, and Gemini quota.` });
}

function getSettingsSnapshot() {
  const hasPrimary = isValidApiKey(currentApiKey);
  const hasBackup = isValidApiKey(backupApiKey);
  const activeClient = getOrderedApiClients()[0];
  return {
    ok: true,
    model: currentModelName,
    hasApiKey: apiClients.length > 0,
    keyCount: apiClients.length,
    apiKeyPreview: hasPrimary ? maskApiKey(currentApiKey) : "",
    backupApiKeyPreview: hasBackup ? maskApiKey(backupApiKey) : "",
    activeKeyLabel: activeClient?.label || "",
    availableModels: getCandidateModels(),
    supportsSettingsApi: !isVercel
  };
}

app.get("/", (_req, res) => res.json({
  ok: true,
  service: "ask-gemini-scan-server",
  model: currentModelName,
  hasApiKey: apiClients.length > 0,
  keyCount: apiClients.length,
  supportsSettingsApi: !isVercel,
  health: "/health"
}));

app.get("/health", (_req, res) => {
  const hasApiKey = apiClients.length > 0;
  res.json({
    ok: hasApiKey,
    model: currentModelName,
    hasApiKey,
    keyCount: apiClients.length,
    supportsSettingsApi: !isVercel
  });
});

app.get("/api/settings", (_req, res) => {
  res.json(getSettingsSnapshot());
});

app.post("/api/settings", (req, res) => {
  if (isVercel) {
    return res.status(403).json({ error: "Settings are managed via Vercel Environment Variables on cloud deployments." });
  }
  try {
    const nextModel = typeof req.body?.model === "string" ? req.body.model.trim() : "";
    const nextApiKey = typeof req.body?.apiKey === "string" ? req.body.apiKey.trim() : "";
    const nextBackupApiKey = typeof req.body?.backupApiKey === "string" ? req.body.backupApiKey.trim() : "";
    const clearBackupApiKey = req.body?.clearBackupApiKey === true;

    if (!nextModel && !nextApiKey && !nextBackupApiKey && !clearBackupApiKey) {
      return res.status(400).json({ error: "Provide a model name or API key to update." });
    }
    if (nextModel && !/^[a-zA-Z0-9._-]{2,80}$/.test(nextModel)) {
      return res.status(400).json({ error: "Invalid model name format." });
    }
    if (nextApiKey && !isValidApiKey(nextApiKey)) {
      return res.status(400).json({ error: "Invalid primary Gemini API key." });
    }
    if (nextBackupApiKey && !isValidApiKey(nextBackupApiKey)) {
      return res.status(400).json({ error: "Invalid backup Gemini API key." });
    }

    const envUpdates = {};
    if (nextModel) {
      currentModelName = nextModel;
      envUpdates.GEMINI_MODEL = nextModel;
    }
    if (nextApiKey) {
      currentApiKey = nextApiKey;
      envUpdates.GEMINI_API_KEY = nextApiKey;
    }
    if (clearBackupApiKey) {
      backupApiKey = "";
      envUpdates.GEMINI_API_KEY_2 = null;
    } else if (nextBackupApiKey) {
      backupApiKey = nextBackupApiKey;
      envUpdates.GEMINI_API_KEY_2 = nextBackupApiKey;
    }
    apiClients = buildApiClients();
    modelCooldowns.clear();
    keyCooldowns.clear();
    lastHealthyModel = "";
    lastHealthyKeyId = "";
    persistEnvUpdates(envUpdates);

    return res.json(getSettingsSnapshot());
  } catch (error) {
    console.error("Failed to update settings:", error?.message || error);
    return res.status(500).json({ error: "Failed to save server settings." });
  }
});

app.post("/api/scan", async (req, res) => {
  try {
    const imageData = req.body?.image;
    if (typeof imageData !== "string" || !imageData.startsWith("data:image/")) {
      return res.status(400).json({ error: "A PNG/JPEG image data URL is required." });
    }
    const match = imageData.match(/^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=]+)$/);
    if (!match) return res.status(400).json({ error: "Unsupported or malformed image." });

    const mimeType = match[1] === "jpg" ? "image/jpeg" : `image/${match[1]}`;
    const imageBuffer = Buffer.from(match[2], "base64");
    if (imageBuffer.length > 8 * 1024 * 1024) {
      return res.status(413).json({ error: "Selected region is too large. Select a smaller area." });
    }

    if (!isVercel) {
      const extractedText = await runLocalOcr(imageBuffer);
      if (!extractedText) {
        return res.status(422).json({
          error: "OCR could not read text in this region. Try selecting a larger, sharper area."
        });
      }

      const prompt = [
        "You are Ask Gemini, a helpful study and coding assistant.",
        "Answer the question extracted from a screenshot.",
        "If it is a multiple-choice question, identify the correct option and explain briefly.",
        "If it is a coding or programming prompt, write complete, runnable, bug-free code in a fenced code block followed by a brief explanation.",
        "OCR-extracted question:",
        extractedText
      ].join("\n");

      const result = await generateWithFallback({ contents: prompt });
      return res.json({ extractedText, answer: result.text, model: result.model });
    }

    const cloudPrompt = [
      "You are Ask Gemini, a helpful study and coding assistant.",
      "Read and answer the question shown in this screenshot.",
      "If it is a multiple-choice question, identify the correct option and explain briefly.",
      "If it is a coding or programming prompt, write complete, runnable, bug-free code in a fenced code block followed by a brief explanation."
    ].join("\n");

    const result = await generateWithFallback({
      contents: [{
        role: "user",
        parts: [
          { text: cloudPrompt },
          { inlineData: { mimeType, data: match[2] } }
        ]
      }]
    });
    return res.json({ extractedText: "", answer: result.text, model: result.model });
  } catch (error) {
    return handleGeminiError(res, error, "Scan request");
  }
});

app.get("/chat", (_req, res) => {
  const chatPath = path.join(__dirname, "chat.html");
  if (!fs.existsSync(chatPath)) {
    return res.status(404).json({ error: "Chat UI not found." });
  }
  return res.sendFile(chatPath);
});

app.post("/api/chat", async (req, res) => {
  try {
    const rawMessages = Array.isArray(req.body?.messages) ? req.body.messages : [];
    const normalized = rawMessages
      .slice(-20)
      .map((msg) => ({
        role: msg?.role === "assistant" || msg?.role === "model" ? "model" : "user",
        text: String(msg?.text || "").trim().slice(0, 8000)
      }))
      .filter((msg) => msg.text.length > 0);

    if (!normalized.length || normalized[normalized.length - 1].role !== "user") {
      return res.status(400).json({ error: "Enter a coding message to send." });
    }

    const pageContext = typeof req.body?.pageContext === "string" ? req.body.pageContext.trim().slice(0, 18000) : "";
    const preferredLanguage = typeof req.body?.language === "string" ? req.body.language.trim().toLowerCase().slice(0, 40) : "";

    const chatRules = [
      "You are Ask Gemini Coding Assistant, a practical software engineering, debugging, SQL, and competitive-programming chatbot.",
      "Help the user write clean, bug-free, complete, runnable code, debug errors, explain algorithms, analyze time/space complexity, and create edge-case tests.",
      "If PAGE_CONTEXT includes a problem statement, starter code (`VISIBLE_OR_DOM_CODE`), or `DETECTED_LANGUAGE`, match its exact class/function signature, parameter types, imports, and I/O format unless the user asks for another language.",
      preferredLanguage ? `Preferred programming language from user: ${preferredLanguage}.` : "",
      "Return valid JSON only matching this exact schema: {\"reply\":\"...\",\"language\":\"...\",\"code\":\"...\"}.",
      "- `reply`: concise explanation, fix summary, or answer (without duplicating the full code block).",
      "- `code`: complete runnable source code without markdown ``` fences, or \"\" if no code snippet is needed.",
      "- `language`: lowercase language identifier (e.g. \"cpp\", \"python\", \"javascript\", \"typescript\", \"java\", \"sql\", \"go\", \"rust\", \"c\", \"csharp\"), or \"\" if `code` is empty."
    ].filter(Boolean).join(" ");

    const contextHeader = pageContext
      ? `${chatRules}\n\nPAGE_CONTEXT:\n${pageContext}`
      : chatRules;

    const contents = [];
    for (const msg of normalized) {
      if (!contents.length && msg.role === "model") continue;
      const last = contents[contents.length - 1];
      if (last && last.role === msg.role) {
        last.parts[0].text += `\n\n${msg.text}`;
      } else {
        contents.push({ role: msg.role, parts: [{ text: msg.text }] });
      }
    }
    if (!contents.length) {
      return res.status(400).json({ error: "Enter a coding message to send." });
    }
    contents[0].parts[0].text = `${contextHeader}\n\nUSER_MESSAGE:\n${contents[0].parts[0].text}`;

    const result = await generateWithFallback({
      contents,
      config: {
        responseMimeType: "application/json",
        temperature: 0.2
      }
    });

    const raw = result.text;
    const parsed = parseModelJson(raw);
    let reply, code, language;
    if (parsed && typeof parsed === "object" && ("reply" in parsed || "code" in parsed)) {
      code = stripCodeFences(parsed.code).slice(0, 16000);
      language = code ? String(parsed.language || preferredLanguage || "").trim().toLowerCase().slice(0, 40) : "";
      reply = String(parsed.reply || (code ? "Here is the code:" : "")).trim().slice(0, 12000);
    } else {
      const codeMatch = raw.match(/```([a-zA-Z0-9_+-]*)\r?\n([\s\S]*?)```/);
      if (codeMatch) {
        code = codeMatch[2].trim().slice(0, 16000);
        language = (codeMatch[1] || preferredLanguage || "").trim().toLowerCase().slice(0, 40);
        reply = raw.replace(codeMatch[0], "").trim().slice(0, 12000) || "Here is the code:";
      } else {
        reply = raw.slice(0, 12000);
        code = "";
        language = "";
      }
    }

    return res.json({ ok: true, reply, code, language, model: result.model || currentModelName });
  } catch (error) {
    return handleGeminiError(res, error, "Coding chat request");
  }
});

app.post("/api/autoscan", async (req, res) => {
  try {
    const domText = typeof req.body?.domText === "string" ? req.body.domText.slice(0, 18000).trim() : "";
    const firstOnly = Boolean(req.body?.firstOnly);
    const hasImage = typeof req.body?.image === "string" && req.body.image.trim().length > 0;

    let mimeType = "";
    let base64Data = "";
    let ocrText = "";

    if (!hasImage) {
      if (domText.length < 20) {
        return res.status(400).json({ error: "Provide domText (>= 20 chars) or a valid PNG/JPEG screenshot." });
      }
    } else {
      const imageData = req.body.image.trim();
      const match = imageData.match(/^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=]+)$/);
      if (!match) {
        return res.status(400).json({ error: "A valid PNG/JPEG/WEBP screenshot is required. Press Alt+X and retry." });
      }
      mimeType = match[1] === "jpg" ? "image/jpeg" : `image/${match[1]}`;
      base64Data = match[2];
      const imageBuffer = Buffer.from(base64Data, "base64");
      if (imageBuffer.length > 6 * 1024 * 1024) {
        return res.status(413).json({ error: "Screenshot is too large. Zoom out or reduce the browser window size, then retry." });
      }

      if (!isVercel && domText.length < 40) {
        try {
          ocrText = (await runLocalOcr(imageBuffer)).slice(0, 16000);
        } catch (ocrErr) {
          console.warn("Local OCR failed, continuing with vision fallback:", ocrErr?.message || ocrErr);
        }
      }
    }

    const baseRules = [
      "You are Ask Gemini AutoScan, a precise study and coding assistant.",
      "Extract visible questions in original order (limit to 1 question if firstOnly is true).",
      "Use visible questions, options, ordering/drag-and-drop steps, and visible code blocks (`VISIBLE_OR_DOM_CODE`, `DETECTED_LANGUAGE`). Ignore navigation, ads, and UI boilerplate.",
      "Handle:",
      "- Single-choice MCQ: put the exact matching option letter/number and text in `answer`.",
      "- Multi-select ('Select all that apply' / checkboxes): list ALL correct options, one per line, in `answer`.",
      "- Ordering / Drag-and-drop steps: return the complete numbered sequence (1, 2, 3...) with exact step text in `answer`.",
      "- Short answer / fill-in-the-blank: put the exact concise answer in `answer`.",
      "- Coding / SQL / debugging questions: provide complete runnable code in `answer` (or `code` + summary in `answer`), matching any signature in `VISIBLE_OR_DOM_CODE`.",
      "Keep `explanation` very concise (max 15 words).",
      'Return strict JSON only matching: {"questions":[{"question":"...","options":["..."],"explanation":"...","answer":"..."}]}. If no question is detected, return {"questions":[]}.'
    ].join(" ");

    const generationConfig = {
      responseMimeType: "application/json",
      temperature: 0,
      maxOutputTokens: firstOnly ? 768 : 1200
    };

    const extractQuestionsList = (rawText) => {
      const parsed = parseModelJson(rawText);
      if (Array.isArray(parsed)) return parsed;
      if (parsed && typeof parsed === "object") {
        if (Array.isArray(parsed.questions)) return parsed.questions;
        if ("question" in parsed || "answer" in parsed) return [parsed];
      }
      return null;
    };

    const parseQuestions = (rawText) => {
      const list = extractQuestionsList(rawText);
      if (!list) {
        const err = new Error("Gemini returned an unreadable answer. Press Retry to try again.");
        err.statusCode = 502;
        throw err;
      }
      return list.slice(0, firstOnly ? 1 : 20).map((q) => ({
        question: String(q?.question || "Question not clearly detected").slice(0, 4000),
        options: Array.isArray(q?.options) ? q.options.slice(0, 12).map((o) => String(o).slice(0, 500)) : [],
        language: String(q?.language || "").trim().toLowerCase().slice(0, 40),
        code: stripCodeFences(q?.code).slice(0, 12000),
        explanation: String(q?.explanation || "").slice(0, 1000),
        answer: String(q?.answer || "No reliable answer returned.").slice(0, 8000)
      }));
    };

    const generateParsedQuestions = async (contents) => {
      const result = await generateWithFallback({
        contents,
        config: generationConfig,
        validateText: (rawText) => Boolean(extractQuestionsList(rawText))
      });
      return { questions: parseQuestions(result.text), model: result.model };
    };

    let contents;
    if (!hasImage) {
      const textOnlyPrompt = `${baseRules}\nExtract and answer the visible questions from the webpage DOM text.\nfirstOnly: ${firstOnly}\nACCESSIBLE_DOM_TEXT:\n${domText}`;
      contents = [{ role: "user", parts: [{ text: textOnlyPrompt }] }];
    } else if (isVercel) {
      const cloudPrompt = `${baseRules}\nRead the visible questions, options, ordering steps, diagrams, charts, figures, and code panes from the screenshot and accessible webpage text.\nfirstOnly: ${firstOnly}\nACCESSIBLE_DOM_TEXT:\n${domText}`;
      contents = [{
        role: "user",
        parts: [
          { text: cloudPrompt },
          { inlineData: { mimeType, data: base64Data } }
        ]
      }];
    } else {
      const localPrompt = [
        baseRules,
        "Read the visible questions, options, diagrams, charts, and code panes from the provided text and screenshot.",
        `firstOnly: ${firstOnly}`,
        ocrText ? `OCR_TEXT:\n${ocrText}` : "",
        domText ? `ACCESSIBLE_DOM_TEXT:\n${domText}` : ""
      ].filter(Boolean).join("\n");

      contents = [{
        role: "user",
        parts: [
          { text: localPrompt },
          { inlineData: { mimeType, data: base64Data } }
        ]
      }];
    }

    const { questions, model } = await generateParsedQuestions(contents);
    if (!questions.length) {
      return res.status(422).json({
        error: "No question could be identified from the page text. Falling back or scroll the question clearly into view."
      });
    }

    return res.json({
      questions,
      ocrText,
      model,
      mode: hasImage ? (isVercel ? "cloud-vision" : "local-vision") : "text-only"
    });
  } catch (error) {
    return handleGeminiError(res, error, "AutoScan request");
  }
});

if (!isVercel) {
  process.on("unhandledRejection", (reason) => {
    console.error("Unhandled promise rejection:", reason);
  });
  process.on("uncaughtException", (error) => {
    console.error("Uncaught exception:", error);
    if (error?.code === "EADDRINUSE") process.exit(1);
  });
  app.listen(port, "127.0.0.1", () => {
    console.log(`Ask Gemini local server listening at http://127.0.0.1:${port}`);
    console.log(`Primary model: ${currentModelName} (thinking level: ${configuredThinkingLevel}, strictPrimary: ${strictPrimary}, configured keys: ${apiClients.length})`);
  });
}

export default app;
