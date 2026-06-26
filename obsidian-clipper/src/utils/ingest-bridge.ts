// Claude ingest bridge (service-worker side).
//
// Connects the extension to the local native-messaging host
// (com.agentlebots.claude_ingest), which writes the clipped note into the vault
// and runs an interactive `claude` session in a pseudo-terminal. This module is a
// thin pass-through that relays raw terminal I/O between the host and the session
// UI (ingest-session.html), which renders as an xterm.js terminal.
//
// The session UI normally lives in the browser SIDE PANEL (opened from the clip
// click in popup.ts). If the side panel can't be opened, this module falls back
// to a popup window after a short delay.
//
// Protocol
//   ext  -> host : prepare { sessionId, vault, folder, fileName, content }   (writes the file)
//                  start   { sessionId, cols, rows }                         (spawns claude)
//                  input { sessionId, data } | resize { sessionId, cols, rows } | close { sessionId }
//   host -> ext  : ready { cwd, file } | data { data } | exit { code } | error { message }

const HOST_NAME = 'com.agentlebots.claude_ingest';

interface SessionState {
	sid: string;
	vault: string;
	folder: string;
	fileName: string;
	file: string;
	content: string;
	exited: boolean;
	attachedPort: chrome.runtime.Port | null;
	fallbackTimer: ReturnType<typeof setTimeout> | null;
	windowId: number | null;
}

const sessions = new Map<string, SessionState>();
let latestSessionId: string | null = null;
let panelPort: chrome.runtime.Port | null = null;
let nativePort: chrome.runtime.Port | null = null;
// The tab whose side panel we overrode to show the terminal (so we can revert it).
let panelTabId: number | null = null;

/** Remember which tab's side panel was overridden, so we can restore the clipper's panel. */
export function setIngestPanelTab(tabId: number): void {
	panelTabId = tabId;
}

function restoreClipperSidePanel(): void {
	if (panelTabId == null || !(chrome as any).sidePanel) return;
	const tabId = panelTabId;
	chrome.sidePanel.setOptions({ tabId, path: 'side-panel.html', enabled: true }).catch(() => {});
}

function genId(): string {
	return 'ing_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
}

function getNativePort(): chrome.runtime.Port {
	if (nativePort) return nativePort;
	const port = chrome.runtime.connectNative(HOST_NAME);
	nativePort = port;
	port.onMessage.addListener((msg: any) => handleHostMessage(msg));
	port.onDisconnect.addListener(() => {
		const err = chrome.runtime.lastError?.message || 'Native host disconnected';
		console.error('[ingest] native host disconnected:', err);
		nativePort = null;
		for (const s of sessions.values()) {
			if (!s.exited && s.attachedPort) {
				try { s.attachedPort.postMessage({ type: 'error', message: `Native host disconnected: ${err}\r\n\r\nIs the host installed? Run native-host/install-windows.ps1.` }); } catch { /* gone */ }
			}
		}
	});
	return port;
}

function sendToHost(msg: any): void {
	try { getNativePort().postMessage(msg); }
	catch (e) { console.error('[ingest] post to host failed:', e); nativePort = null; }
}

function handleHostMessage(msg: any): void {
	if (!msg || typeof msg !== 'object') return;
	if (msg.type === 'log') { console.log('[ingest:host]', msg.message); return; }
	const session = msg.sessionId ? sessions.get(msg.sessionId) : null;
	if (!session) return;

	if (msg.type === 'exit') session.exited = true;
	if (session.attachedPort) {
		try { session.attachedPort.postMessage(msg); } catch { /* window/panel gone */ }
	}
	if (msg.type === 'error' && session.windowId != null) {
		chrome.windows.update(session.windowId, { focused: true, drawAttention: true }).catch(() => {});
	}
}

// A UI port (especially the persistent side-panel port) can be re-bound to a new
// session across clips, so wire its listeners only ONCE and look up the current
// session via this map to avoid stacking duplicate listeners.
const portSession = new Map<chrome.runtime.Port, SessionState>();
const wiredPorts = new WeakSet<chrome.runtime.Port>();

function wirePort(port: chrome.runtime.Port): void {
	if (wiredPorts.has(port)) return;
	wiredPorts.add(port);

	port.onMessage.addListener((msg: any) => {
		if (!msg || typeof msg !== 'object') return;
		const session = portSession.get(port);
		if (!session) return;
		switch (msg.action) {
			case 'start':
				sendToHost({ type: 'start', sessionId: session.sid, cols: msg.cols, rows: msg.rows });
				break;
			case 'input':
				sendToHost({ type: 'input', sessionId: session.sid, data: msg.data });
				break;
			case 'resize':
				sendToHost({ type: 'resize', sessionId: session.sid, cols: msg.cols, rows: msg.rows });
				break;
			case 'close':
				sendToHost({ type: 'close', sessionId: session.sid });
				if (port === panelPort) restoreClipperSidePanel();
				break;
		}
	});

	port.onDisconnect.addListener(() => {
		const session = portSession.get(port);
		if (session && session.attachedPort === port) session.attachedPort = null;
		portSession.delete(port);
		if (port === panelPort) panelPort = null;
	});
}

// Bind a UI port to a session and forward I/O.
function attach(session: SessionState, port: chrome.runtime.Port): void {
	if (session.fallbackTimer) { clearTimeout(session.fallbackTimer); session.fallbackTimer = null; }
	session.attachedPort = port;
	portSession.set(port, session);
	wirePort(port);
	port.postMessage({ type: 'init', sid: session.sid, file: session.file });
}

function openFallbackWindow(session: SessionState): void {
	if (session.attachedPort || session.exited) return;
	const url = chrome.runtime.getURL(`ingest-session.html?win=${encodeURIComponent(session.sid)}`);
	chrome.windows.create({ url, type: 'popup', width: 760, height: 640, focused: true })
		.then((win) => { if (win?.id != null) session.windowId = win.id; })
		.catch((e) => console.error('[ingest] fallback window failed:', e));
}

/** Called from the clipper when a note is saved into the vault's raw/ folder. */
export function triggerIngest(opts: { vault: string; folder: string; fileName: string; content: string }): void {
	// Only one active ingest at a time; end the previous one.
	if (latestSessionId) {
		const prev = sessions.get(latestSessionId);
		if (prev && !prev.exited) sendToHost({ type: 'close', sessionId: prev.sid });
		if (prev) sessions.delete(prev.sid);
	}

	const sid = genId();
	const session: SessionState = {
		sid,
		vault: opts.vault,
		folder: opts.folder,
		fileName: opts.fileName,
		file: `${opts.folder}/${opts.fileName}`,
		content: opts.content,
		exited: false,
		attachedPort: null,
		fallbackTimer: null,
		windowId: null,
	};
	sessions.set(sid, session);
	latestSessionId = sid;

	// Tell the host to write the note into the vault now (no Obsidian needed).
	sendToHost({ type: 'prepare', sessionId: sid, vault: opts.vault, folder: opts.folder, fileName: opts.fileName, content: opts.content });

	// If the side panel is already open, point it at this new session.
	if (panelPort) {
		attach(session, panelPort);
	} else {
		// Otherwise wait briefly for the side panel to open; if it doesn't, use a window.
		session.fallbackTimer = setTimeout(() => openFallbackWindow(session), 1500);
	}
}

/** Wire up the long-lived ports from session UIs. Call once at startup. */
export function initIngestBridge(): void {
	chrome.runtime.onConnect.addListener((port) => {
		if (!port.name) return;

		// Side panel: attaches to the latest session (and re-attaches on each new clip).
		if (port.name === 'ingest:panel') {
			panelPort = port;
			port.onDisconnect.addListener(() => { if (panelPort === port) panelPort = null; });
			const session = latestSessionId ? sessions.get(latestSessionId) : null;
			if (session && !session.exited) attach(session, port);
			return;
		}

		// Popup-window fallback: attaches to a specific session id.
		if (port.name.startsWith('ingest:win:')) {
			const sid = port.name.slice('ingest:win:'.length);
			const session = sessions.get(sid);
			if (session && !session.exited) attach(session, port);
			else port.postMessage({ type: 'error', message: 'This ingest session is no longer active.\r\n' });
			return;
		}
	});

	// If a fallback window is closed, shut its claude process down.
	chrome.windows.onRemoved.addListener((windowId) => {
		for (const session of sessions.values()) {
			if (session.windowId === windowId) {
				session.windowId = null;
				if (!session.exited) sendToHost({ type: 'close', sessionId: session.sid });
			}
		}
	});
}
