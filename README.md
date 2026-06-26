# Obsidian Clipper → Claude ingest (live terminal mirror)

When you clip a page into your Obsidian vault's `raw/` folder with the (modified)
Obsidian Web Clipper, the **browser side panel** opens and **mirrors a live,
interactive `claude` session** running in the vault directory. It runs
`claude "ingest raw/<file>.md"` and shows the *entire* Claude Code session as a
real terminal: streamed output, tool calls, `AskUserQuestion` menus, permission
prompts — and you type follow-ups right in it. Close the terminal to end it.

For `raw/` clips, Obsidian is **never opened or focused**: instead of handing the
note to the Obsidian app via an `obsidian://` URL, the native host writes the
`.md` straight into the vault and runs `claude` on it. Obsidian still indexes the
new file on its own. (Non-`raw/` clips use the normal Obsidian flow, unchanged.)

## Why a terminal mirror (and not the claude.ai web session)

Two designs were considered for "show the whole session in the popup":

1. **Mirror the terminal** — run interactive `claude` in a pseudo-terminal
   (node-pty / ConPTY) and render the raw stream with xterm.js. ✅ chosen.
2. **`claude --remote-control` + embed `claude.ai/code/<id>`** — ❌ impossible to
   put *in the popup*: `claude.ai` sends `X-Frame-Options: SAMEORIGIN` so it can't
   be iframed by an extension page, and its sidebar lives in a cross-origin frame
   that the same-origin policy forbids us from hiding. The link could only be
   opened as a normal tab (full sidebar, not embedded), which isn't what we want.

The terminal mirror is fully self-contained, faithful to the real session, and
renders `AskUserQuestion` natively as the actual TUI menu (no headless caveats).

## How it works

A browser extension cannot spawn a terminal, so there are two pieces bridged by
**Chrome Native Messaging**:

```
Obsidian Web Clipper (modified)              native-host/host.js (Node + node-pty)
  raw/ clip → triggerIngest        ──┐          ┌─ prepare: write raw/<file>.md into vault
  popup.ts opens the SIDE PANEL      │ Chrome   │  start:   pty.spawn("claude", ["ingest …"])
  ingest-session (xterm)  ◄── data ──┤ Native  ─┤          streams raw terminal bytes  ──► panel
  keystrokes ── input ───────────────┘ Messaging└─         keystrokes ◄── input ◄── panel
```

- **Trigger / no-Obsidian write:** [`obsidian-note-creator.ts`](obsidian-clipper/src/utils/obsidian-note-creator.ts)
  — for `raw/` clips, sends the note content to the host instead of opening `obsidian://`.
- **Side panel open:** [`popup.ts`](obsidian-clipper/src/core/popup.ts) opens the
  side panel from the clip click (needs the click's user activation).
- **Bridge:** [`ingest-bridge.ts`](obsidian-clipper/src/utils/ingest-bridge.ts) —
  native port ⇄ side-panel (or fallback window) pass-through.
- **Terminal UI:** [`ingest-session.html`](obsidian-clipper/src/ingest-session.html)
  + [`ingest-session.ts`](obsidian-clipper/src/core/ingest-session.ts) (xterm.js).
- **Host:** [`native-host/host.js`](native-host/host.js) — writes the file, node-pty runs `claude`.

Works on Chrome, Opera, Comet, Brave, Edge (all Chromium). If the side panel can't
be opened (e.g. a browser that blocks it), the bridge falls back to a popup window.

## Setup

### 1. Build & load the extension

```powershell
cd obsidian-clipper
npm install
npm run build:chrome      # -> dist/   (or npm run dev:chrome for watch -> dev/)
```

`chrome://extensions` → **Developer mode** → **Load unpacked** → pick
`obsidian-clipper/dist` (or `dev`). Copy the **extension ID**.

### 2. Install the native host (registers it + installs node-pty)

Requires **Node.js** and the **`claude`** CLI on PATH.

```powershell
cd ..\native-host
./install-windows.ps1 -ExtensionId <paste-the-extension-id>
```

This runs `npm install` (for node-pty), writes the host manifest with absolute
paths, and registers it under each Chromium browser's `NativeMessagingHosts`
registry key (HKCU).

### 3. Configure vault location — [`native-host/config.json`](native-host/config.json)

- `vaultBase` — folder containing your vaults; vault path = `vaultBase/<vaultName>`.
  Default `C:/Users/evolv/Documents/AgentleBots/Workspace`.
- `vaults` — optional explicit overrides, e.g. `{ "My Vault": "D:/Vaults/My Vault" }`.
- `claudeCommand` — `claude`, or a full path if not on PATH.
- `claudeArgs` — extra flags, e.g. `["--permission-mode","acceptEdits"]` to reduce
  approval prompts. Default `[]` (you approve in the terminal).
- `ingestPromptTemplate` — `{file}` = `raw/<name>.md`, `{folder}`, `{fileName}`.

### 4. Use it

Clip a page into the vault's `raw/` folder. The terminal popup opens and runs the
ingest. On a vault's first run Claude shows its "trust this folder?" prompt —
answer it in the terminal; it won't ask again.

## Troubleshooting

- **"node-pty is not available"** → `cd native-host && npm install`.
- **"Native host disconnected"** → host didn't start. Check `native-host/host.log`,
  confirm `node` is on PATH, and that the registered manifest's extension ID
  matches the loaded extension.
- **"Vault directory not found"** → fix `vaultBase`/`vaults` in `config.json`.
- **Nothing on clip** → confirm the destination folder is `raw/`; reload the
  extension after rebuilding.
- Logs: `native-host/host.log`; browser side: `chrome://extensions` → the
  extension's *service worker* console.
