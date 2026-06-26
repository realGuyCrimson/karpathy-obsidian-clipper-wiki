#!/usr/bin/env node
'use strict';

// Native messaging host: "com.agentlebots.claude_ingest"
//
// Launched by the browser when the Obsidian Clipper extension connects. For each
// ingest it runs an INTERACTIVE `claude` session inside a pseudo-terminal
// (node-pty / ConPTY) and mirrors the raw terminal stream to an xterm.js terminal
// in the extension popup. Keystrokes flow back into the PTY, so the popup shows
// and drives the ENTIRE Claude Code session — tool calls, AskUserQuestion menus,
// follow-up turns, everything — exactly as a real terminal would.
//
// IMPORTANT: stdout is the native-messaging channel (length-prefixed JSON). Never
// write anything else to stdout. Debug goes to stderr / the log file.

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const HERE = __dirname;
const LOG_FILE = path.join(HERE, 'host.log');

function log(msg) {
	const line = `[${new Date().toISOString()}] ${msg}\n`;
	try { fs.appendFileSync(LOG_FILE, line); } catch { /* ignore */ }
	try { process.stderr.write(line); } catch { /* ignore */ }
}

// node-pty is a native module; load defensively so we can report a clear error.
let pty = null;
let ptyError = null;
try {
	pty = require('node-pty');
} catch (e) {
	ptyError = e.message;
	log('node-pty failed to load: ' + e.message);
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

function loadConfig() {
	const defaults = {
		vaultBase: 'C:/Users/evolv/Documents/AgentleBots/Workspace',
		vaults: {},
		claudeCommand: 'claude',
		// Extra flags for the interactive session (e.g. ["--permission-mode","acceptEdits"]).
		claudeArgs: [],
		// {file} = folder/fileName, plus {folder} and {fileName}.
		ingestPromptTemplate: 'ingest `{file}`',
		fileWaitTimeoutMs: 20000,
	};
	try {
		const raw = fs.readFileSync(path.join(HERE, 'config.json'), 'utf8');
		return Object.assign(defaults, JSON.parse(raw));
	} catch (e) {
		log('No config.json or parse error, using defaults: ' + e.message);
		return defaults;
	}
}

const config = loadConfig();

// Resolve the claude launcher to something CreateProcess/ConPTY can exec. On
// Windows, .cmd/.bat shims must be run via cmd.exe; .exe can run directly.
function resolveClaude(cmd) {
	const tryExts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
	const candidates = [];
	if (path.isAbsolute(cmd)) {
		candidates.push(cmd);
	} else {
		const dirs = (process.env.PATH || '').split(path.delimiter);
		for (const d of dirs) for (const e of tryExts) candidates.push(path.join(d, cmd + e));
		// also allow an absolute-looking cmd that already has an extension
	}
	for (const c of candidates) {
		try { if (fs.existsSync(c)) return c; } catch { /* ignore */ }
	}
	return cmd; // fall back and let the PTY try
}

const CLAUDE_PATH = resolveClaude(config.claudeCommand);
log(`claude resolved to: ${CLAUDE_PATH}`);

// ---------------------------------------------------------------------------
// Native messaging framing
// ---------------------------------------------------------------------------

function send(msg) {
	const json = Buffer.from(JSON.stringify(msg), 'utf8');
	const header = Buffer.alloc(4);
	header.writeUInt32LE(json.length, 0);
	process.stdout.write(Buffer.concat([header, json]));
}

let inBuf = Buffer.alloc(0);
process.stdin.on('data', (chunk) => {
	inBuf = Buffer.concat([inBuf, chunk]);
	while (inBuf.length >= 4) {
		const len = inBuf.readUInt32LE(0);
		if (inBuf.length < 4 + len) break;
		const body = inBuf.slice(4, 4 + len).toString('utf8');
		inBuf = inBuf.slice(4 + len);
		let msg;
		try { msg = JSON.parse(body); } catch (e) { log('bad message: ' + e.message); continue; }
		handleMessage(msg);
	}
});
process.stdin.on('end', () => {
	log('stdin ended; shutting down');
	for (const s of sessions.values()) killTerm(s);
	process.exit(0);
});

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

/** sessionId -> { term, cwd, file } */
const sessions = new Map();

function resolveVaultPath(vault) {
	if (config.vaults && config.vaults[vault]) return config.vaults[vault];
	return path.join(config.vaultBase, vault);
}

function handleMessage(msg) {
	switch (msg.type) {
		case 'prepare': return prepareSession(msg);
		case 'start': return startSession(msg);
		case 'input': return onInput(msg);
		case 'resize': return onResize(msg);
		case 'close': return closeSession(msg.sessionId);
		default: log('unknown message type: ' + msg.type);
	}
}

// prepare: write the clipped note directly into the vault (no Obsidian needed),
// and stash everything the spawn needs. Sent as soon as the user clips.
function prepareSession(msg) {
	const { sessionId, vault, folder, fileName, content } = msg;
	const vaultPath = resolveVaultPath(vault);
	const relPath = `${folder}/${fileName}`;
	const absFile = path.join(vaultPath, folder, fileName);
	const promptText = config.ingestPromptTemplate
		.replace(/{file}/g, relPath)
		.replace(/{folder}/g, folder)
		.replace(/{fileName}/g, fileName);

	if (!fs.existsSync(vaultPath)) {
		send({ type: 'error', sessionId, message: `Vault directory not found:\n${vaultPath}\n\nCheck native-host/config.json (vaultBase / vaults).` });
		return;
	}

	try {
		fs.mkdirSync(path.join(vaultPath, folder), { recursive: true });
		if (typeof content === 'string' && content.length) {
			fs.writeFileSync(absFile, content, 'utf8');
			log(`prepared ${sessionId}: wrote ${absFile} (${content.length} bytes)`);
		} else {
			log(`prepared ${sessionId}: no content, expecting existing file ${absFile}`);
		}
	} catch (e) {
		send({ type: 'error', sessionId, message: `Failed to write note: ${e.message}` });
		return;
	}

	sessions.set(sessionId, { term: null, cwd: vaultPath, file: relPath, prompt: promptText, prepared: true });
}

// start: spawn the interactive claude PTY for an already-prepared session.
function startSession(msg) {
	const { sessionId } = msg;
	const cols = msg.cols || 80;
	const rows = msg.rows || 30;

	if (!pty) {
		send({ type: 'error', sessionId, message: `node-pty is not available (${ptyError}). Run "npm install" in native-host/.` });
		return;
	}
	const session = sessions.get(sessionId);
	if (!session || !session.prepared) {
		send({ type: 'error', sessionId, message: 'Ingest session not prepared (no note to ingest).' });
		return;
	}
	if (session.term) return; // already running

	// Build argv. If claude resolved to a .cmd/.bat we must go through cmd.exe.
	let file = CLAUDE_PATH;
	let args = config.claudeArgs.concat([session.prompt]);
	if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(CLAUDE_PATH)) {
		args = ['/c', CLAUDE_PATH].concat(args);
		file = process.env.ComSpec || 'cmd.exe';
	}

	log(`start ${sessionId}: ${file} ${args.join(' ')} (cwd=${session.cwd}) ${cols}x${rows}`);

	let term;
	try {
		term = pty.spawn(file, args, { name: 'xterm-256color', cols, rows, cwd: session.cwd, env: process.env });
	} catch (e) {
		send({ type: 'error', sessionId, message: `Failed to launch claude: ${e.message}` });
		return;
	}
	session.term = term;

	send({ type: 'ready', sessionId, cwd: session.cwd, file: session.file });

	term.onData((data) => send({ type: 'data', sessionId, data }));
	term.onExit(({ exitCode }) => {
		log(`claude ${sessionId} exited code=${exitCode}`);
		send({ type: 'exit', sessionId, code: exitCode });
		sessions.delete(sessionId);
	});
}

function onInput(msg) {
	const s = sessions.get(msg.sessionId);
	if (s && s.term) { try { s.term.write(msg.data); } catch (e) { log('write failed: ' + e.message); } }
}

function onResize(msg) {
	const s = sessions.get(msg.sessionId);
	if (s && s.term && msg.cols > 0 && msg.rows > 0) {
		try { s.term.resize(msg.cols, msg.rows); } catch (e) { log('resize failed: ' + e.message); }
	}
}

function closeSession(sessionId) {
	const s = sessions.get(sessionId);
	if (!s) return;
	// killTerm triggers the PTY's onExit, which emits the single 'exit' frame.
	killTerm(s);
	sessions.delete(sessionId);
}

function killTerm(session) {
	const term = session && session.term;
	if (!term) return;
	try {
		const pid = term.pid;
		term.kill();
		if (process.platform === 'win32' && pid) {
			spawn('taskkill', ['/pid', String(pid), '/T', '/F']);
		}
	} catch (e) { log('kill failed: ' + e.message); }
	session.term = null;
}

log(`host started (node ${process.version}, ${os.platform()}, pty=${pty ? 'ok' : 'MISSING'})`);
