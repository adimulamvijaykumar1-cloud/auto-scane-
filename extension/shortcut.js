(() => {
  if (typeof window.__askGeminiShortcutCleanup === "function") {
    try {
      window.__askGeminiShortcutCleanup();
    } catch {}
  }

  function sendTrigger(type) {
    try {
      if (!chrome.runtime?.id) {
        cleanup();
        return;
      }
      Promise.resolve(chrome.runtime.sendMessage({ type })).catch(() => {});
    } catch {
      cleanup();
    }
  }

  function onKeyDown(e) {
    if (!chrome.runtime?.id) {
      cleanup();
      return;
    }

    const code = e.code || "";
    const key = typeof e.key === "string" ? e.key.toLowerCase() : "";

    const isAltX = e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && (code === "KeyX" || key === "x");
    const isCtrlShiftQ = e.ctrlKey && !e.metaKey && e.shiftKey && !e.altKey && (code === "KeyQ" || key === "q");
    const isCtrlSlash = e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && (code === "Slash" || key === "/");

    if (isAltX) {
      e.preventDefault();
      e.stopImmediatePropagation();
      sendTrigger("AUTOSCAN_TRIGGER_SCAN");
      return;
    }

    if (isCtrlShiftQ || isCtrlSlash) {
      e.preventDefault();
      e.stopImmediatePropagation();
      sendTrigger("AUTOSCAN_TRIGGER_TOGGLE");
    }
  }

  function cleanup() {
    window.removeEventListener("keydown", onKeyDown, true);
  }

  window.__askGeminiShortcutCleanup = cleanup;
  window.addEventListener("keydown", onKeyDown, true);
})();
