// Controller for the Claude ingest session popup (ingest-session.html).
//
// Renders the live, interactive `claude` session as a real terminal using
// xterm.js. Raw PTY bytes arrive from the native host (via the service worker)
// and are written straight to the terminal; keystrokes are sent back. The popup
// therefore mirrors the ENTIRE Claude Code session — output, tool calls,
// AskUserQuestion menus, and follow-up turns — and you interact with it just
// like a terminal.

import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';

const params = new URLSearchParams(location.search);
// Either the side panel (attaches to the latest session) or a fallback popup
// window bound to a specific session id.
const isPanel = params.get('panel') === '1';
const winSid = params.get('win') || '';
const portName = isPanel ? 'ingest:panel' : `ingest:win:${winSid}`;

const dot = document.getElementById('dot') as HTMLSpanElement;
const titleEl = document.getElementById('title') as HTMLSpanElement;
const cwdEl = document.getElementById('cwd') as HTMLElement;
const statusEl = document.getElementById('status') as HTMLSpanElement;
const closeBtn = document.getElementById('close') as HTMLButtonElement;
const wrap = document.getElementById('term-wrap') as HTMLDivElement;

const term = new Terminal({
	cursorBlink: true,
	fontFamily: '"Cascadia Code", "Cascadia Mono", Consolas, "Courier New", monospace',
	fontSize: 13,
	scrollback: 10000,
	theme: {
		background: '#1a1b26',
		foreground: '#c0caf5',
		cursor: '#c0caf5',
		black: '#15161e', red: '#f7768e', green: '#9ece6a', yellow: '#e0af68',
		blue: '#7aa2f7', magenta: '#bb9af7', cyan: '#7dcfff', white: '#a9b1d6',
		brightBlack: '#414868', brightRed: '#f7768e', brightGreen: '#9ece6a',
		brightYellow: '#e0af68', brightBlue: '#7aa2f7', brightMagenta: '#bb9af7',
		brightCyan: '#7dcfff', brightWhite: '#c0caf5',
	},
});
const fit = new FitAddon();
term.loadAddon(fit);
term.open(wrap);

let started = false;
let exited = false;

const port = chrome.runtime.connect({ name: portName });

function setStatus(state: 'running' | 'exited' | 'error', label: string) {
	dot.className = `dot ${state}`;
	statusEl.textContent = label;
}

function doFit() {
	try { fit.fit(); } catch { /* terminal not ready */ }
}

// Send the initial size + start once we know the terminal dimensions.
function start() {
	if (started) return;
	started = true;
	doFit();
	port.postMessage({ action: 'start', cols: term.cols, rows: term.rows });
}

port.onMessage.addListener((msg: any) => {
	switch (msg.type) {
		case 'init':
			titleEl.firstChild!.textContent = msg.file || 'claude session';
			// A new session attached (e.g. another clip while the panel is open): reset.
			if (started) { term.reset(); }
			started = false;
			exited = false;
			closeBtn.textContent = 'Close terminal';
			start();
			break;
		case 'ready':
			setStatus('running', 'running');
			if (msg.cwd) cwdEl.textContent = msg.cwd;
			break;
		case 'data':
			term.write(msg.data);
			break;
		case 'exit':
			exited = true;
			setStatus('exited', `exited (${msg.code})`);
			term.write(`\r\n\x1b[2m── claude exited (code ${msg.code}). You can close this terminal. ──\x1b[0m\r\n`);
			closeBtn.textContent = 'Close';
			break;
		case 'error':
			setStatus('error', 'error');
			term.write(`\r\n\x1b[31m${String(msg.message).replace(/\n/g, '\r\n')}\x1b[0m\r\n`);
			break;
	}
});

port.onDisconnect.addListener(() => {
	if (!exited) setStatus('error', 'disconnected');
});

// Keystrokes -> PTY.
term.onData((data) => {
	if (!exited) port.postMessage({ action: 'input', data });
});

// Keep the PTY size in sync with the window.
let resizeTimer: number | undefined;
function onResize() {
	window.clearTimeout(resizeTimer);
	resizeTimer = window.setTimeout(() => {
		doFit();
		if (started && !exited) port.postMessage({ action: 'resize', cols: term.cols, rows: term.rows });
	}, 80);
}
window.addEventListener('resize', onResize);

closeBtn.addEventListener('click', () => {
	port.postMessage({ action: 'close' });
	setStatus('error', 'closing…');
	setTimeout(() => window.close(), 150);
});

term.focus();
