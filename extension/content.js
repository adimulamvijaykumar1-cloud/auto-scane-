(() => {
  if (window.__askGeminiAutoScanInstalled && chrome.runtime?.id) return;
  window.__askGeminiAutoScanInstalled = true;

  let host, shadow;
  let currentServer = "http://127.0.0.1:3037";
  let loadedModel = "";
  let supportsSettingsApi = true;
  let busy = false;
  let chatBusy = false;
  let minimized = false;
  let panelHidden = false;
  let settingsOpen = false;
  let activeMode = "scan";
  let lastQuestions = [];
  let chatHistory = [];
  let prefs = { firstOnly: false, autoSelect: false, autoSubmit: false, autoLoop: false };
  let autoLoopState = { active: false, count: 0 };
  const MAX_AUTO_LOOP_QUESTIONS = 50;

  const $ = (s) => shadow?.querySelector(s);

  function isContextInvalidatedError(err) {
    const msg = String(err?.message || err || "");
    return !chrome.runtime?.id || /extension context invalidated|receiving end does not exist/i.test(msg);
  }

  async function safeSendMessage(payload) {
    if (!chrome.runtime?.id) {
      throw new Error("Extension context invalidated. Refresh this webpage (F5) once and scan again.");
    }
    try {
      return await chrome.runtime.sendMessage(payload);
    } catch (err) {
      if (isContextInvalidatedError(err)) {
        throw new Error("Extension context invalidated. Refresh this webpage (F5) once and scan again.");
      }
      throw err;
    }
  }

  function loadPreferences(callback) {
    try {
      if (!chrome.runtime?.id || !chrome.storage?.local) return;
      chrome.storage.local.get(["firstOnly", "autoSelect", "autoSubmit", "autoLoop", "autoLoopSession"], (stored) => {
        if (chrome.runtime.lastError || !stored) return;
        prefs.firstOnly = Boolean(stored.firstOnly);
        prefs.autoSelect = stored.autoSelect === true;
        prefs.autoSubmit = stored.autoSubmit === true && prefs.autoSelect;
        prefs.autoLoop = stored.autoLoop === true && prefs.autoSelect && prefs.autoSubmit;
        syncPrefCheckboxes();
        if (typeof callback === "function") callback(stored);
      });
    } catch {}
  }

  function savePreferences() {
    try {
      if (!chrome.runtime?.id || !chrome.storage?.local) return;
      chrome.storage.local.set({
        firstOnly: Boolean(prefs.firstOnly),
        autoSelect: Boolean(prefs.autoSelect),
        autoSubmit: Boolean(prefs.autoSubmit),
        autoLoop: Boolean(prefs.autoLoop)
      });
    } catch {}
  }

  function persistAutoLoopSession(active, count = 0) {
    try {
      if (!chrome.runtime?.id || !chrome.storage?.local) return;
      if (!active) {
        chrome.storage.local.remove("autoLoopSession");
        return;
      }
      chrome.storage.local.set({
        autoLoopSession: { active: true, count, updatedAt: Date.now() }
      });
    } catch {}
  }

  function syncPrefCheckboxes() {
    const firstEl = $("#firstOnly");
    const selectEl = $("#autoSelect");
    const submitEl = $("#autoSubmit");
    const loopEl = $("#autoLoop");
    if (firstEl) firstEl.checked = Boolean(prefs.firstOnly);
    if (selectEl) selectEl.checked = Boolean(prefs.autoSelect);
    if (submitEl) {
      submitEl.disabled = !prefs.autoSelect;
      submitEl.checked = Boolean(prefs.autoSelect && prefs.autoSubmit);
    }
    if (loopEl) {
      loopEl.disabled = !(prefs.autoSelect && prefs.autoSubmit);
      loopEl.checked = Boolean(prefs.autoSelect && prefs.autoSubmit && prefs.autoLoop);
    }
    const stopBtn = $("#stopLoopBtn");
    if (stopBtn) stopBtn.classList.toggle("hidden", !autoLoopState.active);
  }

  function ensurePanel() {
    if (host?.isConnected) return;
    document.querySelectorAll("#ask-gemini-autoscan-host").forEach((stale) => stale.remove());

    host = document.createElement("div");
    host.id = "ask-gemini-autoscan-host";
    host.style.cssText = "all:initial;position:fixed;z-index:2147483647;right:20px;bottom:20px;";
    host.style.display = panelHidden ? "none" : "block";
    shadow = host.attachShadow({ mode: "closed" });
    shadow.innerHTML = `<style>
      *{box-sizing:border-box}
      .panel{font:14px/1.45 system-ui,-apple-system,Segoe UI,sans-serif;color:#18202b;background:rgba(255,255,255,.92);backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);width:min(400px,calc(100vw - 24px));max-height:min(78vh,700px);border:1px solid rgba(203,213,225,.88);border-radius:16px;box-shadow:0 16px 46px rgba(15,23,42,.22);display:flex;flex-direction:column;overflow:hidden;transition:width .15s ease}
      .panel.has-code,.panel.chat-mode{width:min(540px,calc(100vw - 24px))}
      .head{display:flex;align-items:center;gap:9px;padding:11px 13px;background:rgba(241,245,249,.88);border-bottom:1px solid rgba(226,232,240,.9);cursor:move;user-select:none}
      .brand{font-weight:750;flex:1;font-size:14px}
      .btn{border:0;border-radius:8px;padding:7px 10px;background:#e2e8f0;color:#1e293b;cursor:pointer;font:inherit;font-size:13px;font-weight:600}
      .btn:hover{background:#cbd5e1}
      .btn.primary{background:#2563eb;color:white}
      .btn.primary:hover{background:#1d4ed8}
      .btn.danger{background:#dc2626;color:white}
      .btn.danger:hover{background:#b91c1c}
      .btn:disabled{opacity:.55;cursor:not-allowed}
      .body{padding:13px;overflow:auto;overscroll-behavior:contain}
      .status{display:flex;gap:8px;align-items:center;color:#475569;font-size:12px;margin-bottom:10px}
      .dot{width:8px;height:8px;border-radius:50%;background:#2563eb;flex-shrink:0}
      .dot.ok{background:#16a34a}
      .dot.bad{background:#dc2626}
      .spin{border:2px solid #dbeafe;border-top-color:#2563eb;background:transparent;animation:spin .8s linear infinite}
      @keyframes spin{to{transform:rotate(360deg)}}
      h4{margin:11px 0 5px;font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:#64748b}
      .text{white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px;color:#334155}
      .answer{background:#eff6ff;border:1px solid #bfdbfe;padding:10px;border-radius:10px;white-space:pre-wrap;overflow-wrap:anywhere;font-weight:600;color:#0f172a}
      .q{font-weight:650;color:#0f172a}
      .opts{margin:6px 0;padding-left:20px;font-size:13px;color:#334155}
      .actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:11px}
      .error{background:#fef2f2;color:#991b1b;border:1px solid #fecaca;border-radius:9px;padding:10px;white-space:pre-wrap;font-size:13px}
      .autoBanner{margin-top:10px;padding:8px 10px;border-radius:8px;font-size:12px;font-weight:600}
      .autoBanner.ok{background:#f0fdf4;color:#166534;border:1px solid #bbf7d0}
      .autoBanner.warn{background:#fffbeb;color:#92400e;border:1px solid #fde68a}
      .checks{display:flex;flex-direction:column;gap:6px;margin-top:12px;padding-top:10px;border-top:1px solid #e2e8f0}
      .chk{display:flex;gap:7px;align-items:center;font-size:12px;color:#475569;cursor:pointer;user-select:none}
      .chk input:disabled + span{opacity:.55}
      .hidden{display:none!important}
      .collapsed .body{display:none}
      .footRow{display:flex;align-items:center;justify-content:space-between;gap:10px;font-size:11px;color:#64748b;margin-top:12px}
      .linkBtn{border:0;background:none;padding:3px 6px;color:#2563eb;font:inherit;font-size:11px;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;gap:4px;border-radius:6px}
      .linkBtn:hover{background:rgba(37,99,235,.08)}
      .modeTabs{display:flex;gap:6px;margin-bottom:10px;padding:3px;border-radius:10px;background:#e2e8f0;border:1px solid #cbd5e1}
      .modeBtn{flex:1;border:0;border-radius:7px;padding:6px 10px;background:transparent;color:#475569;font:inherit;font-size:12px;font-weight:650;cursor:pointer}
      .modeBtn.active{background:#fff;color:#0f172a;box-shadow:0 1px 3px rgba(15,23,42,.12)}
      .chatBar{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px;flex-wrap:wrap}
      .chatSel{border:1px solid #cbd5e1;background:#fff;color:#0f172a;border-radius:8px;padding:5px 8px;font:inherit;font-size:12px}
      .chatLog{display:flex;flex-direction:column;gap:8px;max-height:260px;overflow-y:auto;padding:8px;border-radius:10px;background:#f8fafc;border:1px solid #e2e8f0;margin-bottom:8px}
      .chatEmpty{font-size:12px;color:#64748b;text-align:center;padding:16px 8px}
      .chatMsg{padding:8px 10px;border-radius:10px;font-size:13px;line-height:1.45;white-space:pre-wrap;overflow-wrap:anywhere}
      .chatMsg.user{align-self:flex-end;max-width:86%;background:#2563eb;color:#fff}
      .chatMsg.assistant{align-self:flex-start;width:100%;background:#fff;color:#0f172a;border:1px solid #e2e8f0}
      .chatMsg.err{align-self:flex-start;width:100%;background:#fef2f2;color:#991b1b;border:1px solid #fecaca}
      .chatChips{display:flex;gap:5px;flex-wrap:wrap;margin-bottom:8px}
      .chatChip{border:1px solid #cbd5e1;background:#fff;color:#334155;border-radius:999px;padding:3px 9px;font:inherit;font-size:11px;font-weight:600;cursor:pointer}
      .chatChip:hover{border-color:#2563eb;color:#2563eb}
      .chatInputRow{display:flex;gap:6px;align-items:flex-end}
      .chatInput{flex:1;min-height:42px;max-height:110px;resize:vertical;border:1px solid #cbd5e1;background:#fff;color:#0f172a;border-radius:9px;padding:8px 10px;font:inherit;font-size:13px}
      .chatInput:focus{outline:2px solid rgba(37,99,235,.35);border-color:#2563eb}
      .codeBox{margin-top:8px;border:1px solid rgba(15,23,42,.22);border-radius:10px;overflow:hidden;background:#0f172a;color:#e2e8f0}
      .codeHead{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 10px;background:#1e293b;border-bottom:1px solid rgba(148,163,184,.2);font-size:11px;font-weight:650;color:#cbd5e1}
      .codeLang{text-transform:uppercase;letter-spacing:.05em}
      .codeBtns{display:flex;gap:6px}
      .codeBtn{border:1px solid rgba(148,163,184,.3);border-radius:6px;padding:3px 8px;background:#334155;color:#f8fafc;cursor:pointer;font:inherit;font-size:11px;font-weight:600}
      .codeBtn:hover{background:#2563eb;border-color:#2563eb}
      .codePre{margin:0;padding:10px;overflow:auto;max-height:260px;font:12px/1.45 ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;white-space:pre;tab-size:2}
      .cfgHead{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px}
      .cfgTitle{font-weight:700;font-size:13px;color:#0f172a}
      .field{margin-bottom:10px}
      .field label{display:block;font-size:11px;font-weight:650;color:#475569;margin-bottom:4px}
      .row{display:flex;gap:6px;align-items:center}
      .inp{width:100%;border:1px solid #cbd5e1;background:#fff;color:#0f172a;border-radius:8px;padding:7px 9px;font:inherit;font-size:12px}
      .inp:focus{outline:2px solid rgba(37,99,235,.35);border-color:#2563eb}
      .hint{font-size:11px;color:#64748b;margin-top:3px}
      .msg{font-size:12px;border-radius:8px;padding:8px 10px;margin-top:8px}
      .msg.ok{background:#f0fdf4;color:#166534;border:1px solid #bbf7d0}
      .msg.err{background:#fef2f2;color:#991b1b;border:1px solid #fecaca}
      @media(max-width:440px){.panel,.panel.has-code,.panel.chat-mode{width:calc(100vw - 24px);max-height:74vh}}
    </style>
    <section class="panel">
      <header class="head">
        <span aria-hidden="true">✦</span>
        <span class="brand">Ask Gemini AutoScan</span>
        <button class="btn" id="min" type="button" title="Minimize">−</button>
        <button class="btn" id="close" type="button" title="Close">×</button>
      </header>
      <div class="body">
        <div class="modeTabs" id="modeTabs">
          <button class="modeBtn active" id="tabScan" type="button">Scan</button>
          <button class="modeBtn" id="tabChat" type="button">Coding Chat</button>
        </div>

        <div id="scanView">
          <div class="status"><span class="dot" id="dot"></span><span id="status">Ready to scan (Alt+X)</span></div>
          <div id="results"></div>
          <div id="autoBanner" class="autoBanner hidden"></div>
          <div id="err" class="error hidden"></div>

          <div class="checks">
            <label class="chk"><input id="firstOnly" type="checkbox"><span>Answer only the first detected question</span></label>
            <label class="chk"><input id="autoSelect" type="checkbox"><span>Auto-select matching answer</span></label>
            <label class="chk"><input id="autoSubmit" type="checkbox" disabled><span>Auto-submit after selecting</span></label>
            <label class="chk"><input id="autoLoop" type="checkbox" disabled><span>Auto-scan &amp; submit until end of questions</span></label>
          </div>

          <div class="actions">
            <button class="btn primary hidden" id="copyCode" type="button">Copy Code</button>
            <button class="btn primary" id="copy" type="button">Copy Answer</button>
            <button class="btn" id="again" type="button">Scan Again</button>
            <button class="btn" id="nextBtn" type="button" title="Advance to the next question and scan">Next Question</button>
            <button class="btn danger hidden" id="stopLoopBtn" type="button">Stop Auto-Run</button>
            <button class="btn hidden" id="askInChat" type="button">Ask in Chat</button>
            <button class="btn primary hidden" id="retry" type="button">Retry</button>
          </div>
        </div>

        <div id="chatView" class="hidden">
          <div class="chatBar">
            <select class="chatSel" id="chatLang" title="Preferred language">
              <option value="">Auto language</option>
              <option value="cpp">C++</option>
              <option value="python">Python</option>
              <option value="javascript">JavaScript</option>
              <option value="typescript">TypeScript</option>
              <option value="java">Java</option>
              <option value="sql">SQL</option>
              <option value="go">Go</option>
              <option value="rust">Rust</option>
              <option value="c">C</option>
            </select>
            <label class="chk" style="font-size:11px"><input id="chatUsePage" type="checkbox" checked><span>Include page problem &amp; code</span></label>
            <button class="btn" id="chatClear" type="button" style="padding:5px 9px;font-size:12px">New Chat</button>
          </div>
          <div class="chatLog" id="chatLog">
            <div class="chatEmpty" id="chatEmpty">Ask anything about the problem or code on this page — write solutions, debug errors, optimize complexity, or generate tests.</div>
          </div>
          <div class="chatChips">
            <button class="chatChip" type="button" data-prompt="Write clean, complete, optimal code for this problem with time and space complexity.">Solve</button>
            <button class="chatChip" type="button" data-prompt="Debug my visible code and fix any logic or edge-case issues.">Debug</button>
            <button class="chatChip" type="button" data-prompt="Optimize the time and space complexity of this solution.">Optimize</button>
            <button class="chatChip" type="button" data-prompt="Explain how the code/algorithm works step by step.">Explain</button>
            <button class="chatChip" type="button" data-prompt="Give edge cases and test cases to verify the code.">Test Cases</button>
          </div>
          <div class="chatInputRow">
            <textarea class="chatInput" id="chatInput" placeholder="Ask a coding question… (Enter to send)"></textarea>
            <button class="btn primary" id="chatSend" type="button">Send</button>
          </div>
          <div class="status" style="margin:8px 0 0"><span class="dot" id="chatDot"></span><span id="chatStatus">Ready for coding chat</span></div>
        </div>

        <div id="settingsView" class="hidden">
          <div class="cfgHead">
            <span class="cfgTitle">Server Settings</span>
            <button class="btn" id="cfgBack" type="button">← Back</button>
          </div>
          <div class="status" style="margin-bottom:10px"><span class="dot" id="cfgDot"></span><span id="cfgStatus">Checking server…</span></div>
          <div class="field">
            <label for="cfgUrl">Backend Server URL (Local or Cloud)</label>
            <div class="row">
              <input class="inp" id="cfgUrl" type="url" placeholder="http://127.0.0.1:3037">
              <button class="btn" id="cfgTest" type="button">Test</button>
            </div>
          </div>
          <div class="field">
            <label for="cfgModel">Gemini Model</label>
            <input class="inp" id="cfgModel" type="text" list="cfgModels" placeholder="gemini-4-hydrogen">
            <datalist id="cfgModels">
              <option value="gemini-4-hydrogen"></option>
              <option value="gemini-3.5-flash-lite"></option>
              <option value="gemini-2.5-flash"></option>
              <option value="gemini-3.1-flash-lite"></option>
              <option value="gemini-3-flash-preview"></option>
              <option value="gemini-flash-latest"></option>
            </datalist>
          </div>
          <div class="field">
            <label for="cfgKey">Gemini API Key (Primary · Key 1)</label>
            <input class="inp" id="cfgKey" type="password" placeholder="Leave blank to keep existing Key 1" autocomplete="off">
            <div class="hint" id="cfgKeyHint">Stored only on your local server (.env)</div>
          </div>
          <div class="field">
            <label for="cfgKey2">Backup Gemini API Key (Failover · Key 2)</label>
            <input class="inp" id="cfgKey2" type="password" placeholder="Leave blank to keep existing Key 2" autocomplete="off">
            <div class="hint" id="cfgKey2Hint">Used automatically if Key 1 hits quota limits</div>
          </div>
          <div class="actions">
            <button class="btn primary" id="cfgSave" type="button">Save Settings</button>
            <button class="btn" id="cfgReset" type="button">Reset URL</button>
          </div>
          <div id="cfgMsg" class="msg hidden"></div>
        </div>

        <div class="footRow">
          <span>Text-first fast scan · Alt+X / Ctrl+Shift+Q</span>
          <button class="linkBtn" id="settingsBtn" type="button" title="Configure backend server, model, and API key">⚙ Server Settings</button>
        </div>
      </div>
    </section>`;

    document.documentElement.appendChild(host);

    for (const evt of ["keydown", "keyup", "keypress"]) {
      shadow.addEventListener(evt, (e) => {
        const tag = e.target?.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") e.stopPropagation();
      });
    }

    $("#close").addEventListener("click", () => {
      stopAutoLoop();
      host.remove();
      host = null;
      settingsOpen = false;
      panelHidden = true;
    });

    $("#min").addEventListener("click", () => {
      minimized = !minimized;
      $(".panel").classList.toggle("collapsed", minimized);
      $("#min").textContent = minimized ? "□" : "−";
    });

    $("#tabScan").addEventListener("click", () => switchMode("scan"));
    $("#tabChat").addEventListener("click", () => switchMode("chat"));
    $("#again").addEventListener("click", () => void requestScan());
    $("#retry").addEventListener("click", () => void requestScan());
    $("#nextBtn").addEventListener("click", () => void goToNextQuestionAndScan());
    $("#stopLoopBtn").addEventListener("click", () => stopAutoLoop("Auto-run stopped by user.", "warn"));
    $("#askInChat").addEventListener("click", () => openChatWithScanContext());

    $("#firstOnly").addEventListener("change", () => {
      prefs.firstOnly = $("#firstOnly").checked;
      savePreferences();
    });
    $("#autoSelect").addEventListener("change", () => {
      prefs.autoSelect = $("#autoSelect").checked;
      if (!prefs.autoSelect) {
        prefs.autoSubmit = false;
        prefs.autoLoop = false;
        stopAutoLoop();
      }
      syncPrefCheckboxes();
      savePreferences();
    });
    $("#autoSubmit").addEventListener("change", () => {
      prefs.autoSubmit = $("#autoSelect").checked && $("#autoSubmit").checked;
      if (!prefs.autoSubmit) {
        prefs.autoLoop = false;
        stopAutoLoop();
      }
      syncPrefCheckboxes();
      savePreferences();
    });
    $("#autoLoop").addEventListener("change", () => {
      prefs.autoLoop = $("#autoSelect").checked && $("#autoSubmit").checked && $("#autoLoop").checked;
      if (!prefs.autoLoop) {
        stopAutoLoop();
      }
      syncPrefCheckboxes();
      savePreferences();
    });

    $("#copyCode").addEventListener("click", async () => {
      const code = lastQuestions.map((q) => q.code).filter(Boolean).join("\n\n");
      if (!code) return;
      await copyTextWithFeedback(code, $("#copyCode"), "Copy Code");
    });

    $("#copy").addEventListener("click", async () => {
      const text = getCopyableResultText();
      await copyTextWithFeedback(text, $("#copy"), "Copy Answer");
    });

    $("#chatSend").addEventListener("click", () => void sendChatMessage());
    $("#chatClear").addEventListener("click", () => clearChatHistory());
    $("#chatInput").addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        void sendChatMessage();
      }
    });
    shadow.querySelectorAll(".chatChip").forEach((chip) => {
      chip.addEventListener("click", () => {
        const prompt = chip.getAttribute("data-prompt");
        if (prompt) void sendChatMessage(prompt);
      });
    });

    $("#settingsBtn").addEventListener("click", () => void toggleSettings(!settingsOpen));
    $("#cfgBack").addEventListener("click", () => void toggleSettings(false));
    $("#cfgTest").addEventListener("click", () => void testServerConnection());
    $("#cfgSave").addEventListener("click", () => void saveServerSettings());
    $("#cfgReset").addEventListener("click", () => {
      $("#cfgUrl").value = "http://127.0.0.1:3037";
      void saveServerSettings();
    });
    $("#cfgUrl").addEventListener("input", () => {
      const val = $("#cfgUrl").value.trim();
      if (val.startsWith("http://127.0.0.1") || val.startsWith("http://localhost")) {
        $("#cfgModel").disabled = false;
        $("#cfgKey").disabled = false;
        $("#cfgKey2").disabled = false;
      }
    });

    const head = $(".head");
    let drag = null;
    head.addEventListener("pointerdown", (e) => {
      if (e.target.closest("button")) return;
      const r = host.getBoundingClientRect();
      drag = { x: e.clientX - r.left, y: e.clientY - r.top };
      head.setPointerCapture(e.pointerId);
    });
    head.addEventListener("pointermove", (e) => {
      if (!drag) return;
      host.style.left = Math.max(0, Math.min(innerWidth - host.offsetWidth, e.clientX - drag.x)) + "px";
      host.style.top = Math.max(0, Math.min(innerHeight - 45, e.clientY - drag.y)) + "px";
      host.style.right = "auto";
      host.style.bottom = "auto";
    });
    head.addEventListener("pointerup", () => { drag = null; });

    syncPrefCheckboxes();
    loadPreferences();
    renderChatHistory();
  }

  function setCfgMessage(text, isError = false) {
    const box = $("#cfgMsg");
    if (!box) return;
    if (!text) {
      box.classList.add("hidden");
      box.textContent = "";
      return;
    }
    box.textContent = text;
    box.className = `msg ${isError ? "err" : "ok"}`;
  }

  function applySettingsSnapshot(data) {
    if (data?.serverUrl) {
      currentServer = data.serverUrl;
      $("#cfgUrl").value = data.serverUrl;
    }
    supportsSettingsApi = data?.supportsSettingsApi !== false;
    const dot = $("#cfgDot");
    dot.classList.remove("spin", "ok", "bad");
    if (data?.connected === false) {
      dot.classList.add("bad");
      $("#cfgStatus").textContent = data.error || "Server unreachable";
    } else if (data?.ok) {
      dot.classList.add("ok");
      $("#cfgStatus").textContent = `Connected · Model: ${data.model || "unknown"}`;
    } else {
      dot.classList.add("bad");
      $("#cfgStatus").textContent = data?.error || "Server unreachable";
    }
    loadedModel = data?.model || "";
    $("#cfgModel").value = loadedModel;
    $("#cfgModel").disabled = data?.connected !== false && !supportsSettingsApi;
    $("#cfgKey").disabled = data?.connected !== false && !supportsSettingsApi;
    $("#cfgKey2").disabled = data?.connected !== false && !supportsSettingsApi;

    if (Array.isArray(data?.availableModels) && data.availableModels.length) {
      const list = $("#cfgModels");
      list.replaceChildren(...data.availableModels.map((m) => {
        const opt = document.createElement("option");
        opt.value = m;
        return opt;
      }));
    }

    if (data?.connected !== false && !supportsSettingsApi) {
      $("#cfgKeyHint").textContent = "Model & API keys are managed on this remote cloud server.";
      $("#cfgKey2Hint").textContent = "";
    } else {
      $("#cfgKeyHint").textContent = data?.apiKeyPreview
        ? `Current Key 1: ${data.apiKeyPreview} (stored in server/.env)`
        : "Stored only on your local server (.env)";
      $("#cfgKey2Hint").textContent = data?.backupApiKeyPreview
        ? `Current Key 2: ${data.backupApiKeyPreview} (active failover ready)`
        : "Optional backup key from another Google Cloud project";
    }
  }

  function switchMode(mode) {
    ensurePanel();
    activeMode = mode === "chat" ? "chat" : "scan";
    if (settingsOpen) {
      settingsOpen = false;
      $("#settingsView").classList.add("hidden");
      $("#settingsBtn").textContent = "⚙ Server Settings";
    }
    $("#modeTabs").classList.remove("hidden");
    $("#tabScan").classList.toggle("active", activeMode === "scan");
    $("#tabChat").classList.toggle("active", activeMode === "chat");
    $("#scanView").classList.toggle("hidden", activeMode !== "scan");
    $("#chatView").classList.toggle("hidden", activeMode !== "chat");
    $(".panel").classList.toggle("chat-mode", activeMode === "chat");
    if (activeMode === "chat") {
      if (!$("#chatLang").value) {
        const detected = detectEditorLanguage();
        if (detected && [...$("#chatLang").options].some((o) => o.value === detected)) {
          $("#chatLang").value = detected;
        }
      }
      setTimeout(() => $("#chatInput")?.focus(), 0);
    }
  }

  async function toggleSettings(open) {
    ensurePanel();
    settingsOpen = Boolean(open);
    $("#modeTabs").classList.toggle("hidden", settingsOpen);
    $("#scanView").classList.toggle("hidden", settingsOpen || activeMode !== "scan");
    $("#chatView").classList.toggle("hidden", settingsOpen || activeMode !== "chat");
    $("#settingsView").classList.toggle("hidden", !settingsOpen);
    $("#settingsBtn").textContent = settingsOpen ? `← Back to ${activeMode === "chat" ? "Chat" : "Scan"}` : "⚙ Server Settings";
    if (!settingsOpen) return;

    setCfgMessage("");
    $("#cfgDot").className = "dot spin";
    $("#cfgStatus").textContent = "Loading server settings…";
    try {
      const data = await safeSendMessage({ type: "AUTOSCAN_GET_SETTINGS" });
      applySettingsSnapshot(data);
    } catch (e) {
      applySettingsSnapshot({ connected: false, serverUrl: currentServer, error: e?.message || "Could not load settings." });
    }
  }

  async function testServerConnection() {
    setCfgMessage("");
    $("#cfgDot").className = "dot spin";
    $("#cfgStatus").textContent = "Testing connection…";
    $("#cfgTest").disabled = true;
    try {
      const data = await safeSendMessage({ type: "AUTOSCAN_TEST_SERVER", serverUrl: $("#cfgUrl").value });
      applySettingsSnapshot({ ...data, connected: Boolean(data?.ok) });
      setCfgMessage(data?.ok ? `Connected to ${data.serverUrl}.` : (data?.error || "Server check failed."), !data?.ok);
    } catch (e) {
      applySettingsSnapshot({ connected: false, error: e?.message || "Connection test failed." });
      setCfgMessage(e?.message || "Connection test failed.", true);
    } finally {
      $("#cfgTest").disabled = false;
    }
  }

  async function saveServerSettings() {
    setCfgMessage("");
    $("#cfgSave").disabled = true;
    $("#cfgDot").className = "dot spin";
    $("#cfgStatus").textContent = "Saving settings…";
    try {
      const nextUrl = $("#cfgUrl").value.trim();
      const nextModel = $("#cfgModel").value.trim();
      const nextKey = $("#cfgKey").value.trim();
      const nextKey2 = $("#cfgKey2").value.trim();
      const urlChanged = nextUrl && nextUrl !== currentServer;
      const modelChanged = nextModel && nextModel !== loadedModel && !urlChanged;

      const data = await safeSendMessage({
        type: "AUTOSCAN_SAVE_SETTINGS",
        serverUrl: nextUrl,
        model: modelChanged ? nextModel : "",
        apiKey: (!urlChanged || supportsSettingsApi) ? nextKey : "",
        backupApiKey: (!urlChanged || supportsSettingsApi) ? nextKey2 : ""
      });
      if (!data?.ok) throw new Error(data?.error || "Could not save settings.");
      $("#cfgKey").value = "";
      $("#cfgKey2").value = "";
      applySettingsSnapshot(data);
      setCfgMessage(data.connected ? "Server settings saved and applied." : "Server URL saved locally (start backend to apply model/key).");
    } catch (e) {
      applySettingsSnapshot({ connected: false, error: e?.message || "Save failed." });
      setCfgMessage(e?.message || "Save failed.", true);
    } finally {
      $("#cfgSave").disabled = false;
    }
  }

  function togglePanelVisibility() {
    if (!host?.isConnected) {
      panelHidden = false;
      ensurePanel();
      return;
    }
    panelHidden = !panelHidden;
    host.style.display = panelHidden ? "none" : "block";
  }

  function setStatus(s, loading = false) {
    ensurePanel();
    if (activeMode === "chat") {
      $("#chatStatus").textContent = s;
      $("#chatDot").className = loading ? "dot spin" : "dot ok";
      return;
    }
    $("#status").textContent = s;
    $("#dot").className = loading ? "dot spin" : "dot ok";
    $("#err").classList.add("hidden");
    $("#retry").classList.add("hidden");
  }

  function setChatStatus(s, state = "") {
    $("#chatStatus").textContent = s;
    const dot = $("#chatDot");
    dot.className = "dot";
    if (state === "spin") dot.classList.add("spin");
    else if (state === "ok") dot.classList.add("ok");
    else if (state === "bad") dot.classList.add("bad");
  }

  function setAutoBanner(text, kind = "ok") {
    const banner = $("#autoBanner");
    if (!banner) return;
    if (!text) {
      banner.className = "autoBanner hidden";
      banner.textContent = "";
      return;
    }
    banner.textContent = text;
    banner.className = `autoBanner ${kind === "warn" ? "warn" : "ok"}`;
  }

  function showError(message) {
    ensurePanel();
    panelHidden = false;
    host.style.display = "block";
    if (activeMode !== "scan") switchMode("scan");
    busy = false;
    $("#status").textContent = "Scan failed";
    $("#dot").className = "dot bad";
    $("#err").textContent = message;
    $("#err").classList.remove("hidden");
    $("#retry").classList.remove("hidden");
    $("#askInChat").classList.remove("hidden");
    $("#again").disabled = false;
  }

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  async function copyTextWithFeedback(text, btn, defaultLabel) {
    try {
      await navigator.clipboard.writeText(text || "");
      if (btn) {
        btn.textContent = "Copied!";
        setTimeout(() => { if (host?.isConnected) btn.textContent = defaultLabel; }, 1200);
      }
      return true;
    } catch {
      setStatus("Clipboard blocked. Select and copy the text manually.", false);
      return false;
    }
  }

  function getCopyableResultText() {
    if (!lastQuestions.length) return shadow.querySelector("#results").innerText;
    return lastQuestions.map((q, i) => {
      const parts = [];
      if (lastQuestions.length > 1) parts.push(`Question ${i + 1}:`);
      if (q.question) parts.push(q.question);
      if (q.code) parts.push(`${q.language ? q.language.toUpperCase() + " " : ""}Code:\n${q.code}`);
      if (q.answer) parts.push(`Answer:\n${q.answer}`);
      if (q.explanation) parts.push(`Explanation:\n${q.explanation}`);
      return parts.join("\n\n");
    }).join("\n\n---\n\n");
  }

  function isVisibleElement(node) {
    if (!node || !node.isConnected) return false;
    const style = getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
    const r = node.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function isLargeVisibleEditor(node) {
    if (!isVisibleElement(node)) return false;
    const r = node.getBoundingClientRect();
    return r.width >= 40 && r.height >= 24;
  }

  async function insertCodeIntoPage(code, btn) {
    const active = document.activeElement;
    const isPlainTextarea = (node) =>
      node &&
      node.tagName === "TEXTAREA" &&
      !node.closest("#ask-gemini-autoscan-host") &&
      !node.classList.contains("ace_text-input") &&
      !node.classList.contains("inputarea") &&
      !node.readOnly &&
      !node.disabled;
    const isEditableDiv = (node) =>
      node &&
      node.isContentEditable &&
      !node.closest("#ask-gemini-autoscan-host") &&
      !node.closest(".monaco-editor") &&
      !node.closest(".ace_editor");

    let targetTextarea = isPlainTextarea(active) ? active : null;
    if (!targetTextarea) {
      const candidates = [...document.querySelectorAll("textarea")].filter((n) => isPlainTextarea(n) && isLargeVisibleEditor(n));
      candidates.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return (rb.width * rb.height) - (ra.width * ra.height);
      });
      targetTextarea = candidates[0] || null;
    }

    if (targetTextarea) {
      targetTextarea.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      if (setter) setter.call(targetTextarea, code);
      else targetTextarea.value = code;
      targetTextarea.dispatchEvent(new Event("input", { bubbles: true }));
      targetTextarea.dispatchEvent(new Event("change", { bubbles: true }));
      if (btn) {
        btn.textContent = "Inserted!";
        setTimeout(() => { if (host?.isConnected) btn.textContent = "Insert"; }, 1400);
      }
      setStatus("Code inserted into textarea.", false);
      return;
    }

    let editable = isEditableDiv(active) ? active : null;
    if (!editable) {
      const candidates = [...document.querySelectorAll(".cm-content[contenteditable='true'], [contenteditable='true']")]
        .filter((n) => isEditableDiv(n) && isLargeVisibleEditor(n));
      editable = candidates[0] || null;
    }
    if (editable) {
      try {
        editable.focus();
        const sel = window.getSelection();
        if (sel) sel.selectAllChildren(editable);
        let pasted = false;
        try {
          const dt = new DataTransfer();
          dt.setData("text/plain", code);
          pasted = editable.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
        } catch {}
        if (!pasted || !(editable.innerText || "").includes(code.slice(0, 20))) {
          document.execCommand("insertText", false, code);
        }
        if (btn) {
          btn.textContent = "Inserted!";
          setTimeout(() => { if (host?.isConnected) btn.textContent = "Insert"; }, 1400);
        }
        setStatus("Code inserted into editor.", false);
        return;
      } catch {}
    }

    const copied = await copyTextWithFeedback(code, btn, "Insert");
    if (copied) {
      if (btn) btn.textContent = "Copied!";
      setStatus("Editor uses sandboxed state — code copied! Click editor and press Ctrl+A then Ctrl+V.", false);
    }
  }

  function buildCodeBox(code, language) {
    const box = el("div", "codeBox");
    const head = el("div", "codeHead");
    head.append(el("span", "codeLang", language || "code"));
    const btns = el("div", "codeBtns");
    const copyBtn = el("button", "codeBtn", "Copy Code");
    copyBtn.type = "button";
    copyBtn.addEventListener("click", () => void copyTextWithFeedback(code, copyBtn, "Copy Code"));
    const insertBtn = el("button", "codeBtn", "Insert");
    insertBtn.type = "button";
    insertBtn.title = "Insert into editor or copy to clipboard";
    insertBtn.addEventListener("click", () => void insertCodeIntoPage(code, insertBtn));
    btns.append(copyBtn, insertBtn);
    head.append(btns);
    const pre = el("pre", "codePre");
    pre.append(el("code", null, code));
    box.append(head, pre);
    return box;
  }

  function renderChatHistory() {
    const log = $("#chatLog");
    if (!log) return;
    log.replaceChildren();
    if (!chatHistory.length) {
      log.append(el("div", "chatEmpty", "Ask anything about the problem or code on this page — write solutions, debug errors, optimize complexity, or generate tests."));
      return;
    }
    for (const item of chatHistory) {
      const msg = el("div", `chatMsg ${item.kind || item.role}`);
      if (item.displayText) msg.append(el("div", null, item.displayText));
      if (item.code) msg.append(buildCodeBox(item.code, item.language));
      log.append(msg);
    }
    log.scrollTop = log.scrollHeight;
  }

  function clearChatHistory() {
    chatHistory = [];
    renderChatHistory();
    setChatStatus("Started new coding chat", "");
  }

  function openChatWithScanContext() {
    switchMode("chat");
    if (lastQuestions.length && !chatHistory.length) {
      const summary = lastQuestions.map((q, i) => [
        lastQuestions.length > 1 ? `Question ${i + 1}: ${q.question}` : q.question,
        q.code ? `Previous generated ${q.language || "code"}:\n${q.code}` : "",
        q.answer ? `Answer: ${q.answer}` : ""
      ].filter(Boolean).join("\n")).join("\n\n");
      chatHistory.push({
        role: "assistant",
        kind: "assistant",
        isScanContext: true,
        displayText: `Loaded scanned context:\n${summary}`,
        text: summary
      });
      renderChatHistory();
    }
    setChatStatus("Ask a follow-up question about this problem or code", "ok");
  }

  async function sendChatMessage(overridePrompt) {
    if (chatBusy) return;
    const input = $("#chatInput");
    const userText = String(overridePrompt ?? input.value).trim();
    if (!userText) return;

    if (!overridePrompt) input.value = "";
    chatHistory.push({ role: "user", kind: "user", displayText: userText, text: userText });
    renderChatHistory();

    chatBusy = true;
    $("#chatSend").disabled = true;
    setChatStatus("Thinking with Gemini…", "spin");

    try {
      const scanCtx = chatHistory.find((item) => item.isScanContext)?.text || "";
      const domCtx = $("#chatUsePage")?.checked ? extractRelevantDomText() : "";
      const pageContext = [scanCtx ? `SCANNED_RESULT_CONTEXT:\n${scanCtx}` : "", domCtx].filter(Boolean).join("\n\n");
      const language = $("#chatLang")?.value || "";
      const apiMessages = chatHistory
        .filter((item) => !item.isScanContext && (item.role === "user" || item.role === "assistant"))
        .map((item) => ({ role: item.role, text: item.text }));

      const data = await safeSendMessage({
        type: "AUTOSCAN_CHAT",
        messages: apiMessages,
        pageContext,
        language
      });
      if (!data?.ok) throw new Error(data?.error || "Coding chat request failed.");

      const res = data.result || {};
      const reply = res.reply || (res.code ? "Here is the code:" : "Done.");
      const code = res.code || "";
      const codeLang = res.language || "";
      const historyText = code ? `${reply}\n\n\`\`\`${codeLang}\n${code}\n\`\`\`` : reply;

      chatHistory.push({
        role: "assistant",
        kind: "assistant",
        displayText: reply,
        text: historyText,
        code,
        language: codeLang
      });
      renderChatHistory();
      setChatStatus(`Ready · ${res.model || "Gemini"}`, "ok");
    } catch (e) {
      chatHistory.pop();
      renderChatHistory();
      const errMsg = e?.message || "Coding chat request failed.";
      const log = $("#chatLog");
      log.append(el("div", "chatMsg err", errMsg));
      log.scrollTop = log.scrollHeight;
      setChatStatus("Chat failed — check Server Settings or retry", "bad");
    } finally {
      chatBusy = false;
      $("#chatSend").disabled = false;
      input?.focus();
    }
  }

  // --- Auto-Select & Auto-Submit Helpers ---
  function serializeMathMl(mathNode) {
    if (!mathNode) return "";
    const tag = (mathNode.localName || mathNode.tagName || "").toLowerCase();
    const children = [...(mathNode.children || [])];
    const ser = (n) => serializeMathMl(n);
    if (tag === "annotation" || tag === "annotation-xml") return "";
    if (tag === "semantics") {
      return children.filter((c) => !/annotation/i.test(c.localName || "")).map(ser).join("");
    }
    if (tag === "mfrac" && children.length >= 2) {
      const num = ser(children[0]).trim();
      const den = ser(children[1]).trim();
      const wrapNum = /[+\-×*÷\s]/.test(num) && !/^\(.*\)$/.test(num) ? `(${num})` : num;
      const wrapDen = /[+\-×*÷\s]/.test(den) && !/^\(.*\)$/.test(den) ? `(${den})` : den;
      return `${wrapNum} / ${wrapDen}`;
    }
    if (tag === "msup" && children.length >= 2) {
      return `${ser(children[0]).trim()}^${ser(children[1]).trim()}`;
    }
    if (tag === "msub" && children.length >= 2) {
      return `${ser(children[0]).trim()}_${ser(children[1]).trim()}`;
    }
    if (tag === "msubsup" && children.length >= 3) {
      return `${ser(children[0]).trim()}_${ser(children[1]).trim()}^${ser(children[2]).trim()}`;
    }
    if (tag === "msqrt") {
      return `sqrt(${children.map(ser).join("")})`;
    }
    if (children.length) return children.map(ser).join("");
    return mathNode.textContent || "";
  }

  function extractKatexHtmlFraction(mfracEl) {
    try {
      const vlist = mfracEl.querySelector(".vlist");
      if (!vlist) return "";
      const rows = [...vlist.children]
        .filter((row) => !row.querySelector(".frac-line") && (row.textContent || "").replace(/[\u200b-\u200d\ufeff\s]/g, "").length > 0)
        .map((row) => ({
          top: row.getBoundingClientRect().top,
          text: extractTextWithMath(row)
        }))
        .filter((r) => r.text.length > 0)
        .sort((a, b) => a.top - b.top);
      if (rows.length >= 2) {
        const num = rows[0].text.trim();
        const den = rows[rows.length - 1].text.trim();
        const wrapNum = /[+\-×*÷\s]/.test(num) && !/^\(.*\)$/.test(num) ? `(${num})` : num;
        const wrapDen = /[+\-×*÷\s]/.test(den) && !/^\(.*\)$/.test(den) ? `(${den})` : den;
        return `${wrapNum} / ${wrapDen}`;
      }
    } catch {}
    return "";
  }

  function extractTextWithMath(node) {
    if (!node) return "";
    try {
      const hasMathElement = Boolean(node.querySelector?.("math"));
      const hasMath = hasMathElement || Boolean(node.querySelector?.(".katex, mjx-container, .mfrac, .MathJax"));
      if (!hasMath) {
        return (node.innerText || node.textContent || "")
          .replace(/[\u200b-\u200d\ufeff\u2061-\u2064]/g, "")
          .replace(/\s+/g, " ")
          .trim();
      }
      const parts = [];
      const walk = (el) => {
        if (!el) return;
        if (el.nodeType === Node.TEXT_NODE) {
          parts.push(el.textContent || "");
          return;
        }
        if (el.nodeType !== Node.ELEMENT_NODE) return;
        const tag = (el.localName || el.tagName || "").toLowerCase();
        if (tag === "script" || tag === "style" || tag === "noscript" || tag === "template") {
          return;
        }
        if (tag === "math") {
          parts.push(` ${serializeMathMl(el)} `);
          return;
        }
        if (el.classList?.contains("MathJax_Preview")) {
          return;
        }
        if (hasMathElement && el.getAttribute?.("aria-hidden") === "true" && !el.querySelector?.("math")) {
          return;
        }
        if (tag === "mjx-math" && el.closest("mjx-container")?.querySelector("mjx-assistive-mml math")) {
          return;
        }
        if (el.classList?.contains("katex-html") && el.closest(".katex")?.querySelector("math")) {
          return;
        }
        if (el.classList?.contains("katex-mathml")) {
          const mathEl = el.querySelector("math");
          if (mathEl) {
            parts.push(` ${serializeMathMl(mathEl)} `);
            return;
          }
        }
        if (el.classList?.contains("mfrac") && !el.closest(".katex")?.querySelector("math")) {
          const fracText = extractKatexHtmlFraction(el);
          if (fracText) {
            parts.push(` ${fracText} `);
            return;
          }
        }
        for (const child of el.childNodes) {
          walk(child);
        }
      };
      walk(node);
      return parts.join("")
        .replace(/[\u200b-\u200d\ufeff\u2061-\u2064]/g, "")
        .replace(/\s+/g, " ")
        .trim();
    } catch {
      return (node.innerText || node.textContent || "")
        .replace(/[\u200b-\u200d\ufeff\u2061-\u2064]/g, "")
        .replace(/\s+/g, " ")
        .trim();
    }
  }

  function normalizeMatchText(str) {
    return String(str || "")
      .replace(/[\u200b-\u200d\ufeff\u2061-\u2064]/g, "")
      .replace(/\u00a0/g, " ")
      .replace(/[\u2018\u2019]/g, "'")
      .replace(/[\u201C\u201D]/g, '"')
      .replace(/[\u2013\u2014]/g, "-")
      .replace(/[×·⋅]/g, "*")
      .replace(/÷/g, "/")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  }

  function canonicalMathExpr(str) {
    return normalizeMatchText(str)
      .replace(/\s*=\s*[^=]+$/, "")
      .replace(/[\s()/*]/g, "");
  }

  function compactMathExpr(str) {
    return normalizeMatchText(str)
      .replace(/\s*([/*^_+\-()=])\s*/g, "$1");
  }

  function parseOptionPrefixAndBody(raw) {
    const cleaned = normalizeMatchText(raw)
      .replace(/^[-*•]+\s*/, "")
      .replace(/^option\s+/i, "");
    const m = cleaned.match(/^(?:\(([a-z0-9]{1,2})\)|([a-z0-9]{1,2})[.):\]-])\s*(.+)$/i);
    if (m) {
      return {
        prefix: (m[1] || m[2] || "").toLowerCase(),
        body: m[3].trim(),
        full: cleaned
      };
    }
    const solo = cleaned.match(/^(?:option\s*)?([a-z]|[1-9][0-9]?)$/i);
    if (solo) {
      return {
        prefix: solo[1].toLowerCase(),
        body: "",
        full: cleaned
      };
    }
    return { prefix: "", body: cleaned, full: cleaned };
  }

  function isElementVisuallyRendered(node) {
    if (!node || !node.isConnected) return false;
    const style = getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
    const r = node.getBoundingClientRect();
    return r.width >= 4 && r.height >= 4;
  }

  function dispatchClickSequence(target) {
    if (!target || !target.isConnected) return;
    try {
      target.scrollIntoView({ block: "nearest", inline: "nearest" });
    } catch {}
    const evtInit = { bubbles: true, cancelable: true, view: window };
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
      try {
        const Ctor = type.startsWith("pointer") && typeof PointerEvent === "function" ? PointerEvent : MouseEvent;
        target.dispatchEvent(new Ctor(type, evtInit));
      } catch {}
    }
  }

  function isOptionControlSelected(control) {
    if (!control) return false;
    if (control.tagName === "INPUT") return Boolean(control.checked);
    const ariaChecked = control.getAttribute("aria-checked");
    if (ariaChecked === "true") return true;
    const ariaSelected = control.getAttribute("aria-selected");
    if (ariaSelected === "true") return true;
    return false;
  }

  function ensureControlSelected(optionItem) {
    const { control, clickTarget, highlightTarget } = optionItem;
    if (isOptionControlSelected(control)) {
      highlightOptionElement(highlightTarget);
      return true;
    }

    dispatchClickSequence(clickTarget);

    if (control?.tagName === "INPUT" && !control.checked) {
      try {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "checked")?.set;
        if (setter) setter.call(control, true);
        else control.checked = true;
        control.dispatchEvent(new Event("input", { bubbles: true }));
        control.dispatchEvent(new Event("change", { bubbles: true }));
      } catch {}
    }

    highlightOptionElement(highlightTarget);
    return true;
  }

  function highlightOptionElement(target) {
    if (!target || !target.isConnected) return;
    const prevOutline = target.style.outline;
    const prevOutlineOffset = target.style.outlineOffset;
    target.style.outline = "2px solid #16a34a";
    target.style.outlineOffset = "2px";
    setTimeout(() => {
      if (target.isConnected) {
        target.style.outline = prevOutline;
        target.style.outlineOffset = prevOutlineOffset;
      }
    }, 3200);
  }

  function collectPageOptionControls() {
    const controls = [];
    const seenTargets = new Set();

    const addCandidate = (control, clickTarget, rawText) => {
      if (!clickTarget || !clickTarget.isConnected) return;
      if (clickTarget.closest("#ask-gemini-autoscan-host")) return;
      if (control?.disabled || control?.getAttribute("aria-disabled") === "true") return;
      if (!isElementVisuallyRendered(clickTarget) && !isElementVisuallyRendered(control)) return;

      const text = String(rawText || "").replace(/\s+/g, " ").trim();
      if (!text || text.length > 600) return;

      const keyNode = control || clickTarget;
      if (seenTargets.has(keyNode) || seenTargets.has(clickTarget)) return;
      seenTargets.add(keyNode);
      seenTargets.add(clickTarget);

      const parsed = parseOptionPrefixAndBody(text);
      controls.push({
        control: control || clickTarget,
        clickTarget,
        highlightTarget: isElementVisuallyRendered(clickTarget) ? clickTarget : control,
        rawText: text,
        prefix: parsed.prefix,
        body: parsed.body,
        full: parsed.full
      });
    };

    const nativeInputs = [...document.querySelectorAll('input[type="radio"], input[type="checkbox"]')];
    for (const input of nativeInputs) {
      if (input.closest("#ask-gemini-autoscan-host")) continue;
      let assocLabel = input.labels?.[0] || null;
      if (!assocLabel && input.id) {
        try {
          assocLabel = document.querySelector(`label[for="${CSS.escape(input.id)}"]`);
        } catch {}
      }
      if (!assocLabel) assocLabel = input.closest("label");

      let container = assocLabel || input.closest("[role='listitem'], [role='option'], [role='radio'], [role='checkbox'], [class*='option' i], [class*='choice' i], li, .form-check, .radio, .checkbox");
      let text = assocLabel ? extractTextWithMath(assocLabel) : "";

      if (!text && container && container.querySelectorAll('input[type="radio"], input[type="checkbox"]').length <= 1) {
        text = extractTextWithMath(container);
      }

      if (!text) {
        let probe = input.parentElement;
        let bestProbe = null;
        let bestText = "";
        for (let depth = 0; depth < 6 && probe && probe !== document.body; depth += 1) {
          const inputCount = probe.querySelectorAll('input[type="radio"], input[type="checkbox"]').length;
          if (inputCount > 1) break;
          if (probe.matches("form") || probe.querySelector("button[type='submit'], input[type='submit']")) break;
          const candidateText = extractTextWithMath(probe);
          if (candidateText && candidateText.length <= 400 && isElementVisuallyRendered(probe)) {
            bestProbe = probe;
            bestText = candidateText;
            // Stop once we hit an explicit option/list item container, otherwise keep climbing single-input wrappers
            if (probe.matches("[role='listitem'], [role='option'], li, label, [class*='option' i], [class*='choice' i]")) break;
          }
          probe = probe.parentElement;
        }
        if (bestProbe) {
          container = bestProbe;
          text = bestText;
        }
      }

      if (!text) {
        const val = (input.getAttribute("aria-label") || input.value || "").trim();
        if (val && val.toLowerCase() !== "on" && !/^[0-9a-f-]{12,}$/i.test(val)) {
          text = val;
        }
      }

      const clickTarget = (isElementVisuallyRendered(assocLabel) && text && assocLabel && extractTextWithMath(assocLabel) === text)
        ? assocLabel
        : (isElementVisuallyRendered(container) ? container : (isElementVisuallyRendered(assocLabel) ? assocLabel : input));

      addCandidate(input, clickTarget, text);
    }

    const ariaOptions = [...document.querySelectorAll('[role="radio"], [role="checkbox"]')];
    for (const node of ariaOptions) {
      if (node.closest("#ask-gemini-autoscan-host")) continue;
      const text = extractTextWithMath(node) || (node.getAttribute("aria-label") || "").trim();
      addCandidate(node, node, text);
    }

    if (controls.length === 0) {
      const fallbackContainers = [...document.querySelectorAll("label, [class*='option' i], [class*='choice' i], [data-option], [data-value]")];
      for (const node of fallbackContainers) {
        if (node.closest("#ask-gemini-autoscan-host")) continue;
        if (node.querySelector("input[type='radio'], input[type='checkbox'], [role='radio'], [role='checkbox']")) continue;
        const text = extractTextWithMath(node) || (node.getAttribute("aria-label") || "").trim();
        if (/^(submit|check|next|save\s*&\s*next|reset|skip|end\s*practice)$/i.test(text)) continue;
        addCandidate(node, node, text);
      }
    }

    return controls;
  }

  function scoreOptionMatch(domOpt, targetParsed, questionOptions) {
    if (!targetParsed.full) return 0;

    // 1. Exact full or body match
    if (targetParsed.body && domOpt.body && targetParsed.body === domOpt.body) return 100;
    if (targetParsed.full === domOpt.full) return 100;

    // 1b. Exact compact math expression match (handles spacing around /, *, ^, ())
    const targetCore = targetParsed.body || targetParsed.full;
    const domCore = domOpt.body || domOpt.full;
    const compactTarget = compactMathExpr(targetCore);
    const compactDom = compactMathExpr(domCore);
    if (compactTarget && compactDom && compactTarget === compactDom) return 98;

    // 2. Prefix match (e.g., target "B" or "B) Paris" vs DOM option starting with "B" or matching questionOptions[1])
    if (targetParsed.prefix) {
      if (domOpt.prefix && domOpt.prefix === targetParsed.prefix) {
        if (!targetParsed.body || domOpt.body === targetParsed.body) return 96;
        if (domOpt.body.includes(targetParsed.body) || targetCore.includes(domOpt.body)) return 92;
      }
      if (Array.isArray(questionOptions) && questionOptions.length) {
        const mappedOpt = questionOptions.find((o) => parseOptionPrefixAndBody(o).prefix === targetParsed.prefix);
        if (mappedOpt) {
          const mappedBody = parseOptionPrefixAndBody(mappedOpt).body;
          if (mappedBody && domOpt.body && mappedBody === domOpt.body) return 94;
        }
      }
    }

    // 3. Exact canonical math match (handles KaTeX fraction '/' vs space or trailing '= value')
    const canonTarget = canonicalMathExpr(targetCore);
    const canonDom = canonicalMathExpr(domCore);
    if (canonTarget.length >= 2 && canonTarget === canonDom) return 93;

    // 4. Containment match ONLY for non-symbolic prose (>= 5 chars) to prevent math/number prefix ties
    const isMathOrNumeric = /[0-9!^/*()=]/.test(targetCore) || /[0-9!^/*()=]/.test(domCore);
    if (!isMathOrNumeric && targetCore.length >= 5 && domCore.length >= 5) {
      if (domCore === targetCore) return 98;
      if (domCore.includes(targetCore) || targetCore.includes(domCore)) {
        const negMismatch = (/\bnot\b/.test(domCore) !== /\bnot\b/.test(targetCore));
        if (!negMismatch) return 78;
      }
    }

    return 0;
  }

  function extractTargetAnswerItems(q, domOptions) {
    const rawAnswer = String(q?.answer || "").trim();
    if (!rawAnswer) return [];

    let lines = rawAnswer.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length === 1 && /select all|multiple|checkbox/i.test(q?.question || "")) {
      const wholeParsed = parseOptionPrefixAndBody(lines[0]);
      const wholeHasExact = domOptions.some((o) => scoreOptionMatch(o, wholeParsed, q?.options) >= 92);
      if (!wholeHasExact && /[,;]/.test(lines[0])) {
        const parts = lines[0].split(/[;,]/).map((s) => s.trim()).filter(Boolean);
        if (parts.length > 1) lines = parts;
      }
    }
    return lines.map((line) => parseOptionPrefixAndBody(line)).filter((p) => p.full.length > 0);
  }

  function runAutoSelect(questions) {
    if (!$("#autoSelect")?.checked) return { attempted: false, succeeded: false, selectedLabels: [] };

    const domOptions = collectPageOptionControls();
    if (!domOptions.length) {
      setAutoBanner("⚠ Auto-select skipped: No visible radio/checkbox options found on this page.", "warn");
      return { attempted: true, succeeded: false, noOptions: true, selectedLabels: [] };
    }

    const questionsWithAnswers = questions.filter((q) => !q.code && String(q?.answer || "").trim().length > 0);
    if (!questionsWithAnswers.length) {
      setAutoBanner("⚠ Auto-select skipped: No selectable answer in Gemini response.", "warn");
      return { attempted: true, succeeded: false, selectedLabels: [] };
    }

    const toSelect = [];
    const seenSelected = new Set();

    for (const q of questionsWithAnswers) {
      const targets = extractTargetAnswerItems(q, domOptions);
      if (!targets.length) {
        setAutoBanner("⚠ Auto-select skipped: Could not parse target answer.", "warn");
        return { attempted: true, succeeded: false, selectedLabels: [] };
      }

      for (const target of targets) {
        const scored = domOptions
          .map((opt) => ({ opt, score: scoreOptionMatch(opt, target, q.options) }))
          .filter((item) => item.score >= 78)
          .sort((a, b) => b.score - a.score);

        let chosen = null;
        if (scored.length) {
          const topScore = scored[0].score;
          const tiedTop = scored.filter((item) => item.score === topScore);
          if (tiedTop.length > 1) {
            setAutoBanner(`⚠ Auto-select skipped: Multiple options matched "${target.full}".`, "warn");
            return { attempted: true, succeeded: false, selectedLabels: [] };
          }
          chosen = scored[0].opt;
        } else if (Array.isArray(q.options) && q.options.length >= 2 && q.options.length === domOptions.length) {
          // Positional alignment fallback when math/DOM rendering differs from normalized q.options
          const qOptParsed = q.options.map((o) => {
            const p = parseOptionPrefixAndBody(o);
            return { rawText: String(o), prefix: p.prefix, body: p.body, full: p.full };
          });
          const qMatches = qOptParsed
            .map((qo, idx) => ({ idx, score: scoreOptionMatch(qo, target, []) }))
            .filter((m) => m.score >= 92)
            .sort((a, b) => b.score - a.score);
          const uniqueIdx = qMatches.length === 1 || (qMatches.length > 1 && qMatches[0].score > qMatches[1].score)
            ? qMatches[0].idx
            : -1;
          if (uniqueIdx >= 0) {
            const hasConfirmedAnchor = qOptParsed.some((qo, idx) =>
              idx !== uniqueIdx && scoreOptionMatch(domOptions[idx], qo, []) >= 92
            );
            if (hasConfirmedAnchor) {
              chosen = domOptions[uniqueIdx];
            }
          }
        }

        if (!chosen) {
          const seenPreview = domOptions.map((o) => o.rawText.slice(0, 30)).slice(0, 4).join(" | ");
          setAutoBanner(`⚠ Auto-select skipped: No unambiguous match for "${target.full}" (found: ${seenPreview || "none"}).`, "warn");
          return { attempted: true, succeeded: false, selectedLabels: [] };
        }

        if (!seenSelected.has(chosen.clickTarget)) {
          seenSelected.add(chosen.clickTarget);
          toSelect.push(chosen);
        }
      }
    }

    if (!toSelect.length) {
      setAutoBanner("⚠ Auto-select skipped: No unambiguous match found.", "warn");
      return { attempted: true, succeeded: false, selectedLabels: [] };
    }

    for (const opt of toSelect) {
      ensureControlSelected(opt);
    }

    const selectedLabels = toSelect.map((o) => o.rawText.slice(0, 60));
    setAutoBanner(`✓ Auto-selected: ${selectedLabels.join(" | ")}`, "ok");
    return { attempted: true, succeeded: true, selectedLabels };
  }

  const DESTRUCTIVE_BTN_RE = /\b(end\s*practice|end\s*test|end\s*quiz|reset|skip|clear|cancel|quit|exit|finish\s*test|finish\s*quiz|give\s*up|restart|previous|prev|back)\b/i;
  const SUBMIT_LABEL_RE = /^(submit|submit\s*answer|check|check\s*answer|verify|save\s*&\s*next|save\s*and\s*next|next|next\s*question|continue)(\s*[>→»])?$/i;
  const NEXT_LABEL_RE = /^(next|next\s*question|save\s*&\s*next|save\s*and\s*next|continue|proceed)(\s*[>→»])?$/i;

  function getButtonLabel(btn) {
    return (btn.innerText || btn.value || btn.getAttribute("aria-label") || btn.getAttribute("title") || "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function findSafeSubmitButton() {
    const candidates = [
      ...document.querySelectorAll('button[type="submit"], input[type="submit"]'),
      ...document.querySelectorAll('button, [role="button"], input[type="button"]')
    ];
    const seen = new Set();

    for (const btn of candidates) {
      if (seen.has(btn)) continue;
      seen.add(btn);
      if (btn.closest("#ask-gemini-autoscan-host")) continue;
      if (btn.disabled || btn.getAttribute("aria-disabled") === "true") continue;
      if (!isElementVisuallyRendered(btn)) continue;

      const label = getButtonLabel(btn);
      if (DESTRUCTIVE_BTN_RE.test(label)) continue;

      const isExplicitSubmit = btn.matches('button[type="submit"], input[type="submit"]');
      if (isExplicitSubmit || SUBMIT_LABEL_RE.test(label)) {
        return { btn, label: label || "Submit" };
      }
    }
    return null;
  }

  function findNextQuestionButton(excludeBtn = null) {
    const candidates = [
      ...document.querySelectorAll('button, [role="button"], input[type="button"], input[type="submit"], a.btn, a[class*="next" i], a[aria-label*="next" i]')
    ];
    const seen = new Set();

    for (const btn of candidates) {
      if (seen.has(btn) || btn === excludeBtn) continue;
      seen.add(btn);
      if (btn.closest("#ask-gemini-autoscan-host")) continue;
      if (btn.closest("nav, footer, header")) continue;
      if (btn.disabled || btn.getAttribute("aria-disabled") === "true") continue;
      if (!isElementVisuallyRendered(btn)) continue;

      const label = getButtonLabel(btn);
      if (!label || DESTRUCTIVE_BTN_RE.test(label)) continue;
      if (NEXT_LABEL_RE.test(label) || /^next\s*question$/i.test(btn.getAttribute("aria-label") || "")) {
        return { btn, label };
      }
    }
    return null;
  }

  function getQuestionFingerprint() {
    const domPart = extractRelevantDomText().slice(0, 700);
    const optsPart = collectPageOptionControls().map((o) => o.rawText).join("|").slice(0, 400);
    return `${location.href}::${domPart}::${optsPart}`;
  }

  function isPageLoading() {
    const spinners = document.querySelectorAll('[role="progressbar"], [class*="spinner" i], [class*="loader" i], [class*="loading" i], .animate-spin');
    for (const sp of spinners) {
      if (sp.closest("#ask-gemini-autoscan-host")) continue;
      if (isElementVisuallyRendered(sp)) return true;
    }
    return false;
  }

  function isQuizCompletionPage() {
    const scorecardPattern = /\b(passing\s*score|you\s*passed|practice\s*(complete|summary)|assessment\s*complete|quiz\s*(completed?|finished|submitted|results?)|scorecard|all\s*questions\s*answered)\b/i;
    const isScorecardText = (txt) =>
      scorecardPattern.test(txt) ||
      (/\boverall\s*score\b/i.test(txt) && /\bretake\b/i.test(txt)) ||
      (/\bcorrect\b/i.test(txt) && /\bincorrect\b/i.test(txt) && /\bretake\b/i.test(txt));

    // 1. Check visible results/summary modals (even if modal has a Next button)
    const modals = document.querySelectorAll('[role="dialog"], .modal, [class*="modal" i]');
    for (const modal of modals) {
      if (modal.closest("#ask-gemini-autoscan-host")) continue;
      if (!isElementVisuallyRendered(modal)) continue;
      const modalText = (modal.innerText || modal.textContent || "").slice(0, 3000);
      if (isScorecardText(modalText)) return true;
    }

    // 2. Active enabled quiz options mean we are still on a question
    const options = collectPageOptionControls();
    if (options.length > 0) return false;

    // 3. A visible Next button on a graded question advances to next question or final modal
    if (findNextQuestionButton()) return false;

    const bodyText = (document.body?.innerText || "").slice(0, 5000);
    return isScorecardText(bodyText) || /\b(your\s*(final\s*)?score|thank\s*you\s*for\s*(completing|submitting))\b/i.test(bodyText);
  }

  function stopAutoLoop(bannerText = "", kind = "ok") {
    autoLoopState.active = false;
    autoLoopState.count = 0;
    persistAutoLoopSession(false);
    syncPrefCheckboxes();
    if (bannerText && host?.isConnected) {
      setAutoBanner(bannerText, kind);
      $("#dot").className = kind === "warn" ? "dot bad" : "dot ok";
    }
  }

  async function waitForQuestionSettle(timeoutMs = 4500, requireLoopActive = false) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (!host?.isConnected) return false;
      if (requireLoopActive && !autoLoopState.active) return false;
      const loading = isPageLoading();
      const hasOptions = collectPageOptionControls().length > 0;
      const hasCompletion = isQuizCompletionPage();
      const hasDom = extractRelevantDomText().length >= 35;
      if (!loading && (hasOptions || hasCompletion || hasDom)) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return true;
  }

  async function waitForQuestionChange(prevFingerprint, timeoutMs = 8000, requireLoopActive = false) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      if (!host?.isConnected) return false;
      if (requireLoopActive && !autoLoopState.active) return false;

      if (isPageLoading()) continue;

      const currFingerprint = getQuestionFingerprint();
      if (currFingerprint !== prevFingerprint) {
        const hasOptions = collectPageOptionControls().length > 0;
        const hasCompletion = isQuizCompletionPage();
        const hasDom = extractRelevantDomText().length >= 35;
        if (hasOptions || hasCompletion || hasDom) {
          return true;
        }
      }
    }
    return getQuestionFingerprint() !== prevFingerprint && !isPageLoading();
  }

  async function goToNextQuestionAndScan() {
    ensurePanel();
    if (busy) return;
    const nextMatch = findNextQuestionButton();
    if (!nextMatch) {
      setAutoBanner("⚠ No Next Question button found on this page.", "warn");
      return;
    }

    const prevFingerprint = getQuestionFingerprint();
    setStatus(`Clicking "${nextMatch.label}"…`, true);
    dispatchClickSequence(nextMatch.btn);

    const changed = await waitForQuestionChange(prevFingerprint, 4500, false);
    if (!host?.isConnected) return;
    if (!changed) {
      setAutoBanner(`Clicked "${nextMatch.label}", but the question on this page did not change.`, "warn");
      setStatus("Ready to scan (Alt+X)", false);
      return;
    }

    if (isQuizCompletionPage()) {
      setAutoBanner("✓ Reached end of questions.", "ok");
      setStatus("Quiz complete", false);
      return;
    }

    await new Promise((resolve) => setTimeout(resolve, 350));
    void requestScan();
  }

  async function runAutoSubmit(autoSelectResult) {
    if (!$("#autoSelect")?.checked || !$("#autoSubmit")?.checked) return;
    if (!autoSelectResult?.succeeded) {
      if (autoLoopState.active) {
        stopAutoLoop("⚠ Auto-run stopped: Could not select an unambiguous answer.", "warn");
      }
      return;
    }

    const loopRequested = Boolean($("#autoLoop")?.checked);
    const prevFingerprint = getQuestionFingerprint();

    await new Promise((resolve) => setTimeout(resolve, 320));
    if (!host?.isConnected) return;

    const match = findSafeSubmitButton();
    if (!match) {
      const msg = `✓ Auto-selected: ${autoSelectResult.selectedLabels.join(" | ")} · ⚠ Auto-submit skipped: No safe submit button found.`;
      if (loopRequested || autoLoopState.active) stopAutoLoop(msg, "warn");
      else setAutoBanner(msg, "warn");
      return;
    }

    if (loopRequested) {
      autoLoopState.active = true;
      autoLoopState.count += 1;
      persistAutoLoopSession(true, autoLoopState.count);
      syncPrefCheckboxes();
    }

    dispatchClickSequence(match.btn);
    setAutoBanner(
      `✓ Auto-selected: ${autoSelectResult.selectedLabels.join(" | ")} · ✓ Auto-submitted (${match.label})${loopRequested ? ` · Question #${autoLoopState.count}` : ""}`,
      "ok"
    );

    if (!loopRequested) return;

    setStatus(`Auto-run (#${autoLoopState.count}): waiting for next question…`, true);
    let changed = await waitForQuestionChange(prevFingerprint, 2200, true);
    if (!autoLoopState.active || !host?.isConnected) return;

    // Handle 2-step quizzes (Submit/Check grades in place and reveals a Next Question button).
    const wasSubmitOrCheck = !/^(next|next\s*question|continue|proceed)/i.test(match.label);
    const nextAfterSubmit = wasSubmitOrCheck ? findNextQuestionButton(match.btn) : null;
    if (nextAfterSubmit && !isQuizCompletionPage() && (!changed || collectPageOptionControls().length === 0)) {
      const beforeNextFp = getQuestionFingerprint();
      setStatus(`Auto-run (#${autoLoopState.count}): advancing via "${nextAfterSubmit.label}"…`, true);
      dispatchClickSequence(nextAfterSubmit.btn);
      changed = await waitForQuestionChange(beforeNextFp, 6500, true);
      if (!autoLoopState.active || !host?.isConnected) return;
    } else if (!changed) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      if (!autoLoopState.active || !host?.isConnected) return;
      const retryNext = wasSubmitOrCheck ? findNextQuestionButton(match.btn) : null;
      if (retryNext && !isQuizCompletionPage()) {
        const beforeNextFp = getQuestionFingerprint();
        setStatus(`Auto-run (#${autoLoopState.count}): advancing via "${retryNext.label}"…`, true);
        dispatchClickSequence(retryNext.btn);
        changed = await waitForQuestionChange(beforeNextFp, 6500, true);
        if (!autoLoopState.active || !host?.isConnected) return;
      }
    }

    if (!changed) {
      stopAutoLoop(`✓ Auto-run finished after ${autoLoopState.count} question(s) — reached the end.`, "ok");
      setStatus("Auto-run complete", false);
      return;
    }

    if (isQuizCompletionPage()) {
      stopAutoLoop(`✓ Auto-run complete after ${autoLoopState.count} question(s) — quiz finished.`, "ok");
      setStatus("Auto-run complete", false);
      return;
    }

    if (autoLoopState.count >= MAX_AUTO_LOOP_QUESTIONS) {
      stopAutoLoop(`⚠ Auto-run paused after ${MAX_AUTO_LOOP_QUESTIONS} questions (safety limit).`, "warn");
      setStatus("Auto-run paused", false);
      return;
    }

    await new Promise((resolve) => setTimeout(resolve, 450));
    if (!autoLoopState.active || !host?.isConnected) return;
    void requestScan();
  }

  function render(data) {
    const root = $("#results");
    root.replaceChildren();
    setAutoBanner("");

    const qs = Array.isArray(data.questions)
      ? data.questions
      : [{ question: data.extractedText || "Detected text", options: [], language: "", code: "", answer: data.answer || "No answer returned.", explanation: "" }];

    lastQuestions = qs;
    const hasAnyCode = qs.some((q) => Boolean(q?.code));
    $(".panel").classList.toggle("has-code", hasAnyCode);
    $("#copyCode").classList.toggle("hidden", !hasAnyCode);
    $("#copy").classList.toggle("primary", !hasAnyCode);
    $("#askInChat").classList.remove("hidden");

    qs.forEach((q, i) => {
      const block = el("section");
      if (qs.length > 1) block.append(el("h4", null, `Question ${i + 1}`));
      block.append(el("div", "q", q.question || "Question not detected"));
      if (Array.isArray(q.options) && q.options.length) {
        const list = el("ol", "opts");
        q.options.forEach((o) => list.append(el("li", null, String(o))));
        block.append(list);
      }
      if (q.code) {
        block.append(el("h4", null, "Generated code"));
        block.append(buildCodeBox(q.code, q.language));
      }
      if (q.answer) block.append(el("h4", null, "Gemini answer"), el("div", "answer", q.answer));
      if (q.explanation) block.append(el("h4", null, "Explanation"), el("div", "text", q.explanation));
      root.append(block);
    });

    const modeBadge = data.mode === "text-only" ? " · fast text" : "";
    const modelBadge = data.model ? ` · ${data.model}` : "";
    $("#status").textContent = `Answer ready · ${qs.length} question${qs.length === 1 ? "" : "s"}${modeBadge}${modelBadge}`;
    $("#dot").className = "dot ok";
    $("#err").classList.add("hidden");
    $("#retry").classList.add("hidden");
    $("#again").disabled = false;
    busy = false;

    const autoSelectResult = runAutoSelect(qs);
    if (autoSelectResult.succeeded) {
      void runAutoSubmit(autoSelectResult);
    } else if (autoSelectResult.noOptions && ($("#autoLoop")?.checked || autoLoopState.active) && findNextQuestionButton()) {
      autoLoopState.active = true;
      persistAutoLoopSession(true, autoLoopState.count);
      syncPrefCheckboxes();
      void goToNextQuestionAndScan();
    } else if (autoLoopState.active) {
      stopAutoLoop("⚠ Auto-run stopped: No unambiguous answer match to auto-select.", "warn");
    }
  }

  function waitForPaint() {
    return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }

  async function captureViewportScreenshot() {
    setStatus("Capturing visible page…", true);
    host.style.display = "none";
    await waitForPaint();
    let response;
    try {
      response = await safeSendMessage({ type: "AUTOSCAN_RECAPTURE" });
    } finally {
      if (host?.isConnected && !panelHidden) host.style.display = "block";
    }
    const screenshot = response?.screenshot;
    if (!screenshot) {
      throw new Error(response?.error || "Could not capture the page. Use Alt+X while the target tab is active.");
    }
    return screenshot;
  }

  async function requestScan(explicitScreenshot) {
    ensurePanel();
    if (activeMode !== "scan") switchMode("scan");
    if (settingsOpen) void toggleSettings(false);
    panelHidden = false;
    host.style.display = "block";
    if (busy) return;

    busy = true;
    minimized = false;
    $(".panel").classList.remove("collapsed");
    $("#min").textContent = "−";
    $("#again").disabled = true;
    $("#results").replaceChildren();
    setAutoBanner("");

    try {
      if (autoLoopState.active && isPageLoading()) {
        setStatus("Waiting for question to finish loading…", true);
        await waitForQuestionSettle(4500, true);
        if (!autoLoopState.active || !host?.isConnected) {
          busy = false;
          $("#again").disabled = false;
          return;
        }
      }

      if (autoLoopState.active && isQuizCompletionPage()) {
        busy = false;
        $("#again").disabled = false;
        stopAutoLoop(`✓ Auto-run complete after ${autoLoopState.count} question(s) — quiz finished.`, "ok");
        setStatus("Auto-run complete", false);
        return;
      }

      setStatus("Extracting page text…", true);
      const domText = extractRelevantDomText();
      const firstOnly = Boolean($("#firstOnly")?.checked);
      const visualMedia = hasVisualQuestionMedia();

      // Text-first fast path when >= 40 chars of DOM text and no visual diagram/media.
      if (!explicitScreenshot && domText.length >= 40 && !visualMedia) {
        setStatus("Scanning text with Gemini…", true);
        const fastRes = await safeSendMessage({
          type: "AUTOSCAN_PROCESS",
          server: currentServer,
          domText,
          firstOnly
        });

        if (fastRes?.ok) {
          render(fastRes.result);
          return;
        }

        // Fall back to screenshot automatically on HTTP 422.
        if (fastRes?.status !== 422) {
          throw new Error(fastRes?.error || "Backend request failed.");
        }
        setStatus("No question in text; falling back to screenshot…", true);
      }

      const screenshot = explicitScreenshot || (await captureViewportScreenshot());
      setStatus("Analyzing page with Gemini…", true);
      const visionRes = await safeSendMessage({
        type: "AUTOSCAN_PROCESS",
        server: currentServer,
        image: screenshot,
        domText,
        firstOnly
      });
      if (!visionRes?.ok) {
        if (visionRes?.status === 422 && autoLoopState.active) {
          busy = false;
          $("#again").disabled = false;
          stopAutoLoop(`✓ Auto-run complete after ${autoLoopState.count} question(s) — no more questions detected.`, "ok");
          setStatus("Auto-run complete", false);
          return;
        }
        throw new Error(visionRes?.error || "Backend request failed.");
      }
      render(visionRes.result);
    } catch (e) {
      if (autoLoopState.active) {
        stopAutoLoop();
      }
      const msg = e?.name === "AbortError"
        ? "Request timed out after 90 seconds. Check the server and retry."
        : (String(e?.message || "").includes("Failed to fetch")
          ? `Cannot reach backend at ${currentServer}. Check Server Settings or start the local server, then retry.`
          : (e?.message || "Unexpected scan error."));
      showError(msg);
    }
  }

  function hasVisualQuestionMedia() {
    try {
      const mediaNodes = document.querySelectorAll("img, svg, canvas, video, [role='img']");
      for (const node of mediaNodes) {
        if (node.closest("#ask-gemini-autoscan-host")) continue;
        if (node.closest("header, nav, footer, [role='navigation'], [role='banner']")) continue;
        const clsAndAlt = `${node.className || ""} ${node.getAttribute("alt") || ""} ${node.getAttribute("aria-label") || ""}`;
        if (/(avatar|logo|favicon|emoji|badge|spinner|loader)/i.test(clsAndAlt)) continue;

        const style = getComputedStyle(node);
        if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") continue;

        const r = node.getBoundingClientRect();
        if (r.bottom <= 0 || r.right <= 0 || r.top >= window.innerHeight || r.left >= window.innerWidth) continue;

        // Ignore small icons <= 72x48.
        if (r.width <= 72 && r.height <= 48) continue;

        if (node.tagName === "IMG" && node.complete && node.naturalWidth === 0) continue;
        if (r.width >= 72 || r.height >= 48) return true;
      }
    } catch {}
    return false;
  }

  function detectEditorLanguage() {
    const knownLangs = ["python3", "python", "javascript", "typescript", "java", "cpp", "c++", "csharp", "c#", "sql", "mysql", "postgresql", "golang", "go", "rust", "ruby", "php", "swift", "kotlin", "scala", "bash", "shell", "c"];
    const normalizeLang = (raw) => {
      const s = String(raw || "").trim().toLowerCase();
      if (!s) return "";
      const hit = knownLangs.find((l) => s === l || s.includes(l));
      if (!hit) return "";
      if (hit === "python3") return "python";
      if (hit === "c++") return "cpp";
      if (hit === "c#") return "csharp";
      if (hit === "golang") return "go";
      return hit;
    };
    try {
      const attrNode = document.querySelector("[data-mode-id], [data-language], .cm-content[data-language], code[class*='language-']");
      if (attrNode && !attrNode.closest("#ask-gemini-autoscan-host")) {
        const clsMatch = (attrNode.className || "").match(/language-([a-z0-9_+-]+)/i);
        const lang = normalizeLang(attrNode.getAttribute("data-mode-id") || attrNode.getAttribute("data-language") || clsMatch?.[1]);
        if (lang) return lang;
      }
      for (const sel of document.querySelectorAll("select, button[aria-haspopup], [data-cy='lang-select'], [class*='lang' i] button, [class*='language' i]")) {
        if (sel.closest("#ask-gemini-autoscan-host")) continue;
        const val = sel.tagName === "SELECT" ? (sel.selectedOptions?.[0]?.textContent || sel.value) : (sel.innerText || sel.getAttribute("aria-label") || "");
        if (val && val.length <= 40) {
          const lang = normalizeLang(val);
          if (lang) return lang;
        }
      }
    } catch {}
    return "";
  }

  function extractCodeContext() {
    try {
      const blocks = [];
      const seen = new Set();
      const addBlock = (raw) => {
        const cleaned = (raw || "").replace(/\u00a0/g, " ").replace(/\n{3,}/g, "\n\n").trim();
        if (cleaned.length >= 12 && cleaned.length <= 3000 && !seen.has(cleaned)) {
          seen.add(cleaned);
          blocks.push(cleaned);
        }
      };

      for (const container of document.querySelectorAll(".ace_text-layer, .cm-content, .CodeMirror-code, .view-lines")) {
        if (container.closest("#ask-gemini-autoscan-host")) continue;
        const lineNodes = container.querySelectorAll(".ace_line, .cm-line, .CodeMirror-line, .view-line");
        const text = lineNodes.length
          ? [...lineNodes].map((n) => n.textContent || "").join("\n")
          : (container.innerText || container.textContent || "");
        addBlock(text);
      }

      for (const ta of document.querySelectorAll("textarea")) {
        if (ta.closest("#ask-gemini-autoscan-host") || ta.classList.contains("ace_text-input") || ta.classList.contains("inputarea")) continue;
        const val = (ta.value || "").trim();
        if (val.length >= 12 && (val.includes("\n") || /[{}();=]|def |function |class |SELECT /i.test(val))) addBlock(val);
      }

      for (const pre of document.querySelectorAll("pre, code")) {
        if (pre.closest("#ask-gemini-autoscan-host, .ace_text-layer, .cm-content, .CodeMirror-code, .view-lines")) continue;
        if (pre.tagName === "CODE" && pre.closest("pre")) continue;
        const text = (pre.innerText || pre.textContent || "").trim();
        if (pre.tagName === "PRE" || text.includes("\n") || /[{}();]/.test(text)) addBlock(text);
      }

      const detectedLang = detectEditorLanguage();
      const currentCode = blocks.join("\n\n").slice(0, 3000);
      const langLine = detectedLang ? `DETECTED_LANGUAGE: ${detectedLang}\n` : "";
      if (currentCode) {
        return `${langLine}VISIBLE_OR_DOM_CODE:\n${currentCode}`;
      }
      return detectedLang ? `DETECTED_LANGUAGE: ${detectedLang}` : "";
    } catch {
      return "";
    }
  }

  function extractRelevantDomText() {
    try {
      const selector = [
        "h1", "h2", "h3", "p", "label", "li", "pre", "blockquote", "td", "th",
        "[role=question]", "[role=option]", "[role=listitem]", "[role=checkbox]", "[role=radio]",
        "[draggable=true]", "[data-rbd-draggable-id]", "[data-track-load='description_content']",
        ".problem-statement", ".challenge-body", ".question",
        "[class*=question i]", "[class*=problem i]", "[class*=description i]",
        "[class*=option i]", "[class*=choice i]", "[class*=step i]", "[class*=prompt i]", "[class*=statement i]",
        "input[type=radio]", "input[type=checkbox]"
      ].join(",");

      const nodes = [...document.querySelectorAll(selector)];
      const seen = new Set();
      const lines = [];

      for (const n of nodes) {
        if (n.closest("#ask-gemini-autoscan-host")) continue;
        if (n.closest("header, nav, footer")) continue;
        if (n.querySelector(".monaco-editor, .cm-content, .CodeMirror, .ace_editor, textarea")) continue;
        const text = (n.matches("input")
          ? (n.labels?.[0] ? extractTextWithMath(n.labels[0]) : (n.getAttribute("aria-label") || ""))
          : extractTextWithMath(n)
        ).replace(/\s+/g, " ").trim();

        if (text.length > 1 && text.length < 2000 && !seen.has(text)) {
          seen.add(text);
          lines.push(text);
          if (lines.length >= 80) break;
        }
      }

      const codeSection = extractCodeContext();
      if (codeSection) {
        const codeLines = codeSection.split(/\r?\n/);
        for (const cl of codeLines) {
          if (lines.length >= 80) break;
          if (cl.trim()) lines.push(cl);
        }
      }

      return lines.slice(0, 80).join("\n").slice(0, 6000);
    } catch {
      return "";
    }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === "AUTOSCAN_PING") {
      sendResponse({ ok: true });
      return false;
    }
    if (msg?.type === "AUTOSCAN_HIDE_FOR_CAPTURE") {
      if (host?.isConnected) {
        host.style.display = "none";
        waitForPaint().then(() => sendResponse({ ok: true }));
        return true;
      }
      sendResponse({ ok: true });
      return false;
    }
    if (msg?.type === "AUTOSCAN_START") {
      currentServer = msg.server || currentServer;
      void requestScan(msg.screenshot);
      return false;
    }
    if (msg?.type === "AUTOSCAN_TOGGLE_VISIBILITY") {
      togglePanelVisibility();
      return false;
    }
    if (msg?.type === "AUTOSCAN_ERROR") {
      showError(msg.error || "Unable to start scan on this page.");
      return false;
    }
    return false;
  });

  // Resume active multi-page auto-run if a full-page navigation occurred after Submit/Next.
  loadPreferences((stored) => {
    const sess = stored?.autoLoopSession;
    if (!sess?.active || Date.now() - Number(sess.updatedAt || 0) > 30000) {
      if (sess) persistAutoLoopSession(false);
      return;
    }
    if (!(prefs.autoSelect && prefs.autoSubmit && prefs.autoLoop)) {
      persistAutoLoopSession(false);
      return;
    }
    if ((sess.count || 0) >= MAX_AUTO_LOOP_QUESTIONS || isQuizCompletionPage()) {
      ensurePanel();
      stopAutoLoop(
        isQuizCompletionPage()
          ? `✓ Auto-run complete after ${sess.count || 0} question(s) — quiz finished.`
          : `⚠ Auto-run paused after ${MAX_AUTO_LOOP_QUESTIONS} questions (safety limit).`,
        isQuizCompletionPage() ? "ok" : "warn"
      );
      return;
    }

    autoLoopState.active = true;
    autoLoopState.count = Number(sess.count || 0);
    setTimeout(() => {
      if (!chrome.runtime?.id || !autoLoopState.active) return;
      ensurePanel();
      syncPrefCheckboxes();
      void requestScan();
    }, 800);
  });
})();
