const DEFAULT_SERVER = "http://127.0.0.1:3037";
const runningTabs = new Set();
const recentActions = new Map();

function isDuplicateTrigger(action, tabId, windowMs = 350) {
  const key = `${action}:${tabId || "global"}`;
  const now = Date.now();
  const prev = recentActions.get(key) || 0;
  if (now - prev < windowMs) return true;
  recentActions.set(key, now);
  return false;
}

function normalizeServerUrl(raw) {
  const input = typeof raw === "string" ? raw.trim() : "";
  if (!input) return DEFAULT_SERVER;
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    throw new Error("Enter a valid server URL (e.g. https://your-server.vercel.app or http://127.0.0.1:3037).");
  }
  const isLocal = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  if (parsed.protocol === "https:") return parsed.origin;
  if (parsed.protocol === "http:" && isLocal) return parsed.origin;
  throw new Error("Remote servers must use https:// (or use http://127.0.0.1:3037 locally).");
}

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 15000) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
  const data = await response.json().catch(() => null);
  if (!data) {
    if (response.status === 404) {
      const origin = new URL(url).origin;
      const err = new Error(`Endpoint not found (HTTP 404) at ${origin}. Switch ⚙ Server Settings to http://127.0.0.1:3037 or redeploy the backend.`);
      err.status = 404;
      throw err;
    }
    const err = new Error(`Backend returned an unreadable response (HTTP ${response.status}).`);
    err.status = response.status;
    throw err;
  }
  if (!response.ok) {
    const err = new Error(data.error || `Backend request failed (${response.status}).`);
    err.status = response.status;
    throw err;
  }
  return data;
}

async function fetchServerStatus(serverUrl) {
  const health = await fetchJsonWithTimeout(`${serverUrl}/health`, {}, 5000);
  if (health.supportsSettingsApi === false) {
    return { supportsSettingsApi: false, ...health };
  }
  try {
    const settings = await fetchJsonWithTimeout(`${serverUrl}/api/settings`, {}, 5000);
    return { supportsSettingsApi: true, ...settings };
  } catch {
    return { supportsSettingsApi: false, ...health };
  }
}

async function getServerUrl() {
  try {
    const stored = await chrome.storage.local.get(["serverUrl"]);
    return normalizeServerUrl(stored?.serverUrl || DEFAULT_SERVER);
  } catch {
    return DEFAULT_SERVER;
  }
}

async function ensureContentScript(tabId) {
  try {
    const pong = await chrome.tabs.sendMessage(tabId, { type: "AUTOSCAN_PING" });
    if (pong?.ok) return;
  } catch {}
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
  } catch {
    throw new Error("Chrome cannot inject AutoScan on this page. Try a normal website; Chrome internal pages and protected pages are blocked.");
  }
}

async function resolveTargetTab(explicitTab) {
  if (explicitTab?.id && explicitTab?.windowId) return explicitTab;
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  return active;
}

async function toggleAutoScanPanel(explicitTab) {
  let tab;
  try {
    tab = await resolveTargetTab(explicitTab);
    if (!tab?.id) throw new Error("No active webpage was found.");
    if (isDuplicateTrigger("toggle", tab.id)) return;
    await ensureContentScript(tab.id);
    await chrome.tabs.sendMessage(tab.id, { type: "AUTOSCAN_TOGGLE_VISIBILITY" });
  } catch (error) {
    if (tab?.id) {
      try {
        await ensureContentScript(tab.id);
        await chrome.tabs.sendMessage(tab.id, {
          type: "AUTOSCAN_ERROR",
          error: error?.message || "Could not hide or show the AutoScan panel."
        });
      } catch (e) {
        console.warn("Visibility toggle unavailable on this tab:", e);
      }
    }
  }
}

async function startScan(explicitTab) {
  let tab;
  try {
    tab = await resolveTargetTab(explicitTab);
    if (!tab?.id || !tab.windowId) throw new Error("No active webpage was found.");
    if (isDuplicateTrigger("scan", tab.id)) return;
    if (runningTabs.has(tab.id)) return;
    runningTabs.add(tab.id);

    await ensureContentScript(tab.id);
    const serverUrl = await getServerUrl();
    await chrome.tabs.sendMessage(tab.id, { type: "AUTOSCAN_START", server: serverUrl });
  } catch (error) {
    if (tab?.id) {
      try {
        await ensureContentScript(tab.id);
        await chrome.tabs.sendMessage(tab.id, {
          type: "AUTOSCAN_ERROR",
          error: error?.message || "Could not start scan on this tab."
        });
      } catch (e) {
        console.warn("AutoScan unavailable on this tab:", e);
      }
    }
  } finally {
    if (tab?.id) runningTabs.delete(tab.id);
  }
}

chrome.commands.onCommand.addListener((command) => {
  if (command === "scan-question") void startScan();
  if (command === "toggle-visibility") void toggleAutoScanPanel();
});

chrome.action.onClicked.addListener((tab) => void startScan(tab));

async function postToBackend(endpointPath, payload, sendResponse, timeoutMs = 90000) {
  const serverUrl = await getServerUrl();
  try {
    const result = await fetchJsonWithTimeout(`${serverUrl}${endpointPath}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    }, timeoutMs);
    sendResponse({ ok: true, result });
  } catch (e) {
    const msg = e?.name === "TimeoutError" || e?.name === "AbortError"
      ? "Request timed out. Check the backend server and retry."
      : (e?.message || `Cannot reach backend at ${serverUrl}. Check Server Settings.`);
    sendResponse({
      ok: false,
      status: e?.status || 0,
      error: msg.includes("fetch")
        ? `Cannot reach the backend at ${serverUrl}. Check Server Settings or your internet connection.`
        : msg
    });
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "AUTOSCAN_TRIGGER_SCAN") {
    void startScan(sender.tab);
    return false;
  }

  if (message?.type === "AUTOSCAN_TRIGGER_TOGGLE") {
    void toggleAutoScanPanel(sender.tab);
    return false;
  }

  if (message?.type === "AUTOSCAN_RECAPTURE") {
    (async () => {
      try {
        const tab = sender.tab || (await resolveTargetTab());
        if (!tab?.id || !tab.windowId) throw new Error("The active tab is unavailable. Press Alt+X again.");
        const screenshot = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: 65 });
        sendResponse({ screenshot });
      } catch (e) {
        sendResponse({ error: e?.message || "Screenshot capture failed." });
      }
    })();
    return true;
  }

  if (message?.type === "AUTOSCAN_PROCESS") {
    const payload = {
      domText: message.domText || "",
      firstOnly: Boolean(message.firstOnly)
    };
    if (typeof message.image === "string" && message.image.length > 0) {
      payload.image = message.image;
    }
    void postToBackend("/api/autoscan", payload, sendResponse);
    return true;
  }

  if (message?.type === "AUTOSCAN_CHAT") {
    void postToBackend("/api/chat", {
      messages: Array.isArray(message.messages) ? message.messages : [],
      pageContext: message.pageContext || "",
      language: message.language || ""
    }, sendResponse);
    return true;
  }

  if (message?.type === "AUTOSCAN_GET_SETTINGS") {
    (async () => {
      const serverUrl = await getServerUrl();
      try {
        const status = await fetchServerStatus(serverUrl);
        sendResponse({ ok: true, serverUrl, connected: true, ...status });
      } catch (e) {
        sendResponse({
          ok: true,
          serverUrl,
          connected: false,
          error: e?.message || `Cannot reach ${serverUrl}`
        });
      }
    })();
    return true;
  }

  if (message?.type === "AUTOSCAN_TEST_SERVER") {
    (async () => {
      try {
        const targetUrl = normalizeServerUrl(message.serverUrl);
        const status = await fetchServerStatus(targetUrl);
        sendResponse({ ok: true, serverUrl: targetUrl, ...status });
      } catch (e) {
        sendResponse({
          ok: false,
          error: e?.message?.includes("fetch")
            ? "Server is unreachable. Check the URL or verify the server is running."
            : (e?.message || "Connection check failed.")
        });
      }
    })();
    return true;
  }

  if (message?.type === "AUTOSCAN_SAVE_SETTINGS") {
    (async () => {
      try {
        const targetUrl = normalizeServerUrl(message.serverUrl);
        await chrome.storage.local.set({ serverUrl: targetUrl });

        const payload = {};
        if (typeof message.model === "string" && message.model.trim()) payload.model = message.model.trim();
        if (typeof message.apiKey === "string" && message.apiKey.trim()) payload.apiKey = message.apiKey.trim();
        if (typeof message.backupApiKey === "string" && message.backupApiKey.trim()) payload.backupApiKey = message.backupApiKey.trim();

        let serverResponse = null;
        if (Object.keys(payload).length > 0) {
          serverResponse = await fetchJsonWithTimeout(`${targetUrl}/api/settings`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
          }, 6000);
        } else {
          serverResponse = await fetchServerStatus(targetUrl).catch(() => null);
        }
        sendResponse({
          ok: true,
          serverUrl: targetUrl,
          connected: Boolean(serverResponse),
          ...(serverResponse || {})
        });
      } catch (e) {
        sendResponse({
          ok: false,
          error: e?.message?.includes("fetch")
            ? "Saved URL locally, but could not reach the server to update model/API key."
            : (e?.message || "Failed to save settings.")
        });
      }
    })();
    return true;
  }

  return false;
});
