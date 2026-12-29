# Ask Gemini AutoScan

Fast **text-first + screenshot fallback** Chrome Manifest V3 extension and Node.js / Vercel backend powered by `@google/genai`.

Press `Alt+X` to scan visible webpage questions, coding prompts, MCQs, multi-selects, or ordering steps and display answers in a draggable Shadow DOM overlay. Press `Ctrl+Shift+Q` (or `Ctrl+/`) to toggle panel visibility without modifying webpage styles.

---

## Project Structure

```text
.
├── api/
│   └── index.mjs           # Re-exports ../server/server.js (root Vercel entry)
├── extension/
│   ├── manifest.json       # Chrome MV3 manifest (Alt+X, Ctrl+Shift+Q)
│   ├── background.js       # Service worker (tab capture, API proxy, settings)
│   ├── shortcut.js         # Early keydown listener (document_start, reload-safe)
│   └── content.js          # Shadow DOM overlay, DOM extraction, auto-select/submit
├── server/
│   ├── api/
│   │   └── index.mjs       # Re-exports ../server.js (Vercel Root Directory: server)
│   ├── package.json        # ESM server dependencies (@google/genai, express, tesseract.js)
│   ├── server.js           # Express app + multi-model wave1/wave2 racing
│   ├── vercel.json         # Vercel function config (maxDuration: 60) & rewrites
│   ├── .env.example        # Environment variable template
│   └── .gitignore
├── .gitignore
└── README.md
```

---

## 1. Local Backend Setup & Run

1. Open a terminal in the `server/` directory:
   ```bash
   cd server
   npm install
   ```
2. Copy `.env.example` to `.env` and add your Gemini API key:
   ```env
   GEMINI_API_KEY=your_actual_gemini_api_key
   GEMINI_MODEL=gemini-4-hydrogen
   PORT=3037
   ```
   Optional environment variables:
   - `GEMINI_THINKING_LEVEL=LOW` (`low`, `medium`, `high`, `xhigh`, or `minimal` for `gemini-4-*` models)
   - `GEMINI_STRICT_PRIMARY=true` (skip parallel wave-1 racing and query only the primary model first)
3. Start the server:
   ```bash
   npm start
   ```
4. Verify the server is running:
   ```bash
   curl http://127.0.0.1:3037/health
   ```
   Expected response: `{ "ok": true, "model": "gemini-4-hydrogen", "hasApiKey": true, "supportsSettingsApi": true }`.

---

## 2. Load the Chrome Extension (Unpacked)

1. Open `chrome://extensions` in Google Chrome.
2. Enable **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select the `extension/` folder (not the repository root).
4. Optional: visit `chrome://extensions/shortcuts` to confirm `Alt+X` (Scan) and `Ctrl+Shift+Q` (Toggle visibility) are assigned.
5. Refresh any already-open webpage once (`F5`) after loading or reloading the extension.

---

## 3. Usage & Features

- **Text-First Fast Path**: When `>= 40` characters of DOM question/option/code text are extracted and no large diagrams, charts, or canvases (`> 72x48`) are present, the extension sends `{ domText, firstOnly }` without capturing a screenshot for ~1–2s responses.
- **Automatic Screenshot Fallback**: If visual media is detected, DOM text is `< 40` chars, or text-only returns HTTP `422`, the extension automatically captures a JPEG screenshot (`quality: 65`) and falls back to vision/OCR.
- **Shortcuts**:
  - `Alt+X` (or clicking the extension icon): start a scan.
  - `Ctrl+Shift+Q` or `Ctrl+/`: hide/show the overlay panel without altering webpage styles.
- **Opt-In Auto-Select & Auto-Submit (Both OFF by default)**:
  - **Auto-select matching answer**: matches single-choice and multi-select controls (`radio`, `checkbox`, ARIA roles, labels) only when there is an unambiguous match.
  - **Auto-submit after selecting**: remains disabled unless Auto-select is enabled and an unambiguous selection succeeded; waits ~320 ms, then clicks a safe visible submit button (ignoring destructive actions like `End Practice`, `Reset`, or `Skip`).
- **Server Settings**: click **⚙ Server Settings** inside the panel to switch between local (`http://127.0.0.1:3037`) and Vercel cloud URLs, test connectivity, or update the local server model and API key.

---

## 4. Deploy Backend to Vercel

1. Push this repository to GitHub (make sure `server/.env` is not committed).
2. In the Vercel Dashboard, import the repository and set **Root Directory** to `server`.
3. Add Environment Variables in Vercel Project Settings:
   - `GEMINI_API_KEY`: your Gemini API key
   - `GEMINI_MODEL`: `gemini-4-hydrogen`
   - Optional: `GEMINI_THINKING_LEVEL=LOW`
4. Deploy and verify `https://<your-app>.vercel.app/health` returns `{ "ok": true, "supportsSettingsApi": false, ... }`.
5. In the extension's **⚙ Server Settings**, enter `https://<your-app>.vercel.app`, click **Test**, and click **Save Settings**.

---

## 5. Verification & Test Checklist

- [ ] `cd server && npm install` completes without errors.
- [ ] `node --check extension/background.js`
- [ ] `node --check extension/shortcut.js`
- [ ] `node --check extension/content.js`
- [ ] `node --check server/server.js`
- [ ] `node --check server/api/index.mjs`
- [ ] `node --check api/index.mjs`
- [ ] `node -e "JSON.parse(require('fs').readFileSync('extension/manifest.json','utf8')); console.log('manifest OK')"`
- [ ] `GET /health` and `GET /api/settings` respond with expected JSON.
- [ ] `POST /api/autoscan` validates text-only mode (`domText` >= 20 chars) and screenshot payload constraints (`400`/`413`).
- [ ] `Alt+X` triggers scan on a webpage; `Ctrl+Shift+Q` and `Ctrl+/` toggle panel visibility.
- [ ] Reloading the extension does not hijack webpage shortcuts (`shortcut.js` removes stale listeners).
- [ ] Text-first fast path skips screenshot capture on pure text questions and falls back automatically on `422` or visual media.
- [ ] Auto-select & Auto-submit remain OFF by default and only submit after unambiguous selection.
