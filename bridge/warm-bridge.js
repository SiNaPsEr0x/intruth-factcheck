#!/usr/bin/env node
/*
 * InTruth — Local subscription bridge for Claude Code and ChatGPT/Codex
 * ------------------------------------------------------------------
 * A local HTTP adapter that lets InTruth use either a Claude subscription
 * through Claude Code or a ChatGPT subscription through Codex CLI.
 *
 * HOW IT WORKS
 *   Extension ──POST──▶ bridge ──▶ claude -p / codex exec ──▶ subscription
 *
 * Each request spawns one short-lived CLI process with a fresh context and
 * returns its reply. Requests are independent, with bounded concurrency.
 *
 * (Historical note: an earlier version kept a warm *pool* of persistent
 * Claude Code processes to shave the CLI's cold-start latency. That design
 * was dropped because the pooled stream-json session hangs on a
 * claude-mem `SessionStart` hook that never completes in a persistent
 * process. The one-shot path below is what actually runs.)
 *
 * The bridge speaks the SAME request/response shape as the Anthropic
 * Messages API, so the extension only has to swap the URL:
 *   IN  : { provider:"claude"|"codex", model, system, messages, web_search }
 *   OUT : { content: [ { type:"text", text:"..." } ] }
 *   ERR : { error: { message:"..." } }
 *
 *   NOTE: `max_tokens` and `temperature` are accepted for compatibility but
 *   ignored by both CLI adapters. Codex is pinned to GPT-5.6 Luna with
 *   reasoning disabled; Claude maps the requested alias.
 *
 *   WEB SEARCH: set `web_search: true` (or pass an Anthropic-style `tools`
 *   array containing a web_search tool) to enable native grounding: Claude uses
 *   WebSearch/WebFetch; Codex uses `web_search="live"`. When off, both fast
 *   paths keep web search disabled.
 *   This replaces the old external Serper/SerpAPI search entirely.
 *
 * PREREQUISITES (one time)
 *   1. Install Claude Code and log in once:  claude   (or `claude login`).
 *      The CLI stores your subscription credentials itself; the bridge just
 *      spawns `claude`, which picks them up automatically. No token to manage.
 *   2. For ChatGPT: install Codex CLI and run `codex login`
 *   3. node bridge/warm-bridge.js
 *
 * ENV OVERRIDES (all optional)
 *   BRIDGE_PORT   default 8787
 *   BRIDGE_HOST   default 127.0.0.1
 *   CLAUDE_BIN    optional Claude CLI path
 *   CODEX_BIN     optional native Codex executable path
 *   MAX_INFLIGHT default 2
 *   REQ_TIMEOUT   default 120000 (ms)
 *
 * NOTE: This is a personal / dev tool. It is NOT distributable to other
 * users (they would each need Claude Code + the bridge on their own PC).
 */

'use strict';

const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

// ── Config ──────────────────────────────────────────────────────────────────
const PORT = parseInt(process.env.BRIDGE_PORT || '8787', 10);
const HOST = process.env.BRIDGE_HOST || '127.0.0.1';
const REQ_TIMEOUT = parseInt(process.env.REQ_TIMEOUT || '120000', 10);
const MAX_INFLIGHT = Math.max(1, parseInt(process.env.MAX_INFLIGHT || '2', 10));
const CODEX_MODEL = 'gpt-5.6-luna';
const CODEX_REASONING_EFFORT = 'none';
const IS_WIN = process.platform === 'win32';
// Find the claude binary. On this machine it's an .exe under ~\.local\bin,
// not a .cmd on PATH — so probe the usual spots before falling back to PATH.
function resolveClaudeBin() {
  if (process.env.CLAUDE_BIN) return process.env.CLAUDE_BIN;
  if (IS_WIN) {
    const home = process.env.USERPROFILE || os.homedir();
    for (const c of [
      path.join(home, '.local', 'bin', 'claude.exe'),
      path.join(home, '.local', 'bin', 'claude.cmd'),
    ]) {
      try { if (fs.existsSync(c)) return c; } catch (_) {}
    }
    return 'claude.exe'; // last resort: let PATH + shell resolve it
  }
  return 'claude';
}
const CLAUDE_BIN = resolveClaudeBin();

// Resolve the native Codex binary rather than the npm .cmd shim. This matters on
// Windows: prompts are untrusted transcript text and must never cross a shell.
function resolveCodexBin() {
  if (process.env.CODEX_BIN) return process.env.CODEX_BIN;
  if (IS_WIN) {
    const home = process.env.USERPROFILE || os.homedir();
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    const platform = process.arch === 'arm64' ? 'arm64' : 'x64';
    const rustArch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
    for (const c of [
      path.join(appData, 'npm', 'node_modules', '@openai', 'codex', 'node_modules', '@openai',
        `codex-win32-${platform}`, 'vendor', `${rustArch}-pc-windows-msvc`, 'bin', 'codex.exe'),
      path.join(home, '.local', 'bin', 'codex.exe'),
    ]) {
      try { if (fs.existsSync(c)) return c; } catch (_) {}
    }
    return 'codex.exe';
  }
  return 'codex';
}
const CODEX_BIN = resolveCodexBin();

// Only legacy Claude .cmd/.bat shims need a shell. Codex is always resolved to
// its native executable and receives the prompt over stdin.
const _binExt = path.extname(CLAUDE_BIN).toLowerCase();
const NEEDS_SHELL = IS_WIN && (_binExt === '.cmd' || _binExt === '.bat');
const WORKDIR = os.tmpdir(); // Claude runs outside any project → no CLAUDE.md / project MCP
const CODEX_WORKDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'intruth-codex-'));

// No token management here: `claude` is already logged in on this machine and
// reads its own stored subscription credentials. The spawned processes inherit
// env: process.env, so they authenticate exactly like `claude` in a terminal.

// Empty MCP config so --strict-mcp-config loads *nothing* (faster init, no plugins).
// Must include an (empty) "mcpServers" record — claude rejects a bare "{}".
const EMPTY_MCP = path.join(CODEX_WORKDIR, 'empty-mcp.json');
try {
  fs.writeFileSync(EMPTY_MCP, '{"mcpServers":{}}');
} catch (e) {
  // Surface loudly: without this file every request fails with an opaque
  // "--mcp-config: no such file" from claude instead of a clear cause here.
  log(`⚠ could not write empty MCP config at ${EMPTY_MCP}: ${(e && e.message) || e}`);
}

// Codex structured-output schemas. The grounded pass additionally requires sources.
function verdictSchema(withSources) {
  const properties = {
    claim: { type: 'string' },
    verdict: { type: 'string', enum: ['TRUE', 'SUBSTANTIALLY TRUE', 'FALSE', 'MISLEADING', 'UNVERIFIABLE'] },
    confidence: { type: 'string', enum: ['HIGH', 'MEDIUM', 'LOW'] },
    explanation: { type: 'string' },
    speaker: { type: 'string' },
    speaker_confidence: { type: 'string', enum: ['HIGH', 'MEDIUM', 'LOW'] },
    speaker_confidence_explanation: { type: 'string' },
  };
  if (withSources) properties.sources = { type: 'array', items: { type: 'string' }, maxItems: 3 };
  return {
    type: 'object',
    properties: {
      results: {
        type: 'array',
        items: {
          type: 'object', properties,
          required: Object.keys(properties),
          additionalProperties: false,
        },
      },
    },
    required: ['results'],
    additionalProperties: false,
  };
}
const CODEX_FAST_SCHEMA = path.join(CODEX_WORKDIR, 'fast-schema.json');
const CODEX_WEB_SCHEMA = path.join(CODEX_WORKDIR, 'web-schema.json');
fs.writeFileSync(CODEX_FAST_SCHEMA, JSON.stringify(verdictSchema(false)), { mode: 0o600 });
fs.writeFileSync(CODEX_WEB_SCHEMA, JSON.stringify(verdictSchema(true)), { mode: 0o600 });

// Track every temp file we create so it gets removed when node exits.
// WORKDIR is the OS temp directory and is never removed; CODEX_WORKDIR is ours.
const TEMP_FILES = [EMPTY_MCP, CODEX_FAST_SCHEMA, CODEX_WEB_SCHEMA];
let _cleanedUp = false;
function cleanupTempFiles() {
  if (_cleanedUp) return;
  _cleanedUp = true;
  for (const f of TEMP_FILES) {
    try { fs.unlinkSync(f); } catch (_) {}
  }
  try { fs.rmSync(CODEX_WORKDIR, { recursive: true, force: true }); } catch (_) {}
}
// Runs on any normal or explicit exit; unlinkSync is safe in an 'exit' handler.
process.on('exit', cleanupTempFiles);

// Map whatever the extension sends to a Claude Code model alias.
function mapModel(m) {
  const s = String(m || '').toLowerCase();
  if (s.includes('haiku')) return 'haiku';
  if (s.includes('sonnet')) return 'sonnet';
  if (s.includes('opus')) return 'opus';
  return 'haiku';
}

// ── One-shot invocation ─────────────────────────────────────────────────────
const CHILDREN = new Set();

function killProcessTree(child) {
  if (!child || child.killed) return;
  if (IS_WIN && child.pid) {
    try {
      spawn('taskkill.exe', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore', windowsHide: true,
      });
      return;
    } catch (_) {}
  }
  try { child.kill('SIGKILL'); } catch (_) {}
}

function minimalCodexEnv() {
  const keep = [
    'PATH', 'SystemRoot', 'WINDIR', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
    'PROGRAMDATA', 'TEMP', 'TMP', 'HOMEDRIVE', 'HOMEPATH', 'COMSPEC', 'PATHEXT',
    'CODEX_HOME', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY',
  ];
  const env = {};
  for (const key of keep) if (process.env[key] !== undefined) env[key] = process.env[key];
  return env;
}

// Each request spawns its own short-lived CLI process (no persistent session).
// `--setting-sources project` skips USER settings (where enabledPlugins lives)
// so the claude-mem `SessionStart` hook — which hangs a persistent session —
// never loads; auth still comes from the keychain, read independently of
// settings. cwd is tmpdir → no project settings either → minimal init.
// Pass an AbortSignal to kill the child early (e.g. on request timeout) so a
// slow/hung `claude` process is reaped instead of orphaned.
// `opts.webSearch` toggles Claude's native WebSearch/WebFetch tools for this
// one call: on → allow them (grounded fact verification); off → disallow them
// (fast, knowledge-only pass). Web search is a BUILT-IN Claude Code tool, not
// an MCP server, so it still works with the empty --mcp-config below.
function spawnOneShot(model, text, signal, opts = {}) {
  const args = [
    '-p', text,
    '--model', model,
    '--output-format', 'json',        // one JSON object: { result, is_error, ... }
    '--dangerously-skip-permissions', // non-interactive: never prompt
    '--setting-sources', 'project',   // skip user settings → no claude-mem hook (it hangs);
                                       // auth (keychain) loads independently → login still works.
    '--strict-mcp-config',
    '--mcp-config', EMPTY_MCP,         // load no MCP servers → fast, clean
    // Gate the native web tools per request. Enabling them lets Claude search
    // the internet itself ("cerca con internet") instead of us handing it
    // pre-fetched Serper snippets; disabling them keeps the fast pass offline.
    // `--tools` limits which built-in tools exist at all. It matters because
    // permissions are skipped and the prompt carries untrusted transcript text.
    // Under a shell (.cmd shim) an empty argument would be dropped, so quote it.
    ...(opts.webSearch
      ? ['--tools', 'WebSearch,WebFetch', '--allowedTools', 'WebSearch,WebFetch']
      : ['--tools', NEEDS_SHELL ? '""' : '']),
  ];
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(CLAUDE_BIN, args, {
        cwd: WORKDIR,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: NEEDS_SHELL,   // only .cmd/.bat shims need a shell; .exe spawns directly
        env: process.env,     // Claude reads its own stored subscription credentials
        windowsHide: true,
      });
      CHILDREN.add(child);
    } catch (e) { return reject(e); }

    // Kill the child if the caller aborts (timeout). 'exit' still fires after a
    // kill, so the normal exit handler settles the promise.
    const onAbort = () => killProcessTree(child);
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    const cleanupSignal = () => {
      if (signal) { try { signal.removeEventListener('abort', onAbort); } catch (_) {} }
    };

    let stdout = '', stderr = '';
    try { child.stdin.end(); } catch (_) {}  // empty stdin + EOF → prompt comes from -p, no hang
    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => {
      stderr += c.toString('utf8');
      if (stderr.length > 4000) stderr = stderr.slice(-4000);
    });
    child.on('error', (e) => { CHILDREN.delete(child); cleanupSignal(); reject(e); });
    child.on('exit', (code) => {
      CHILDREN.delete(child);
      cleanupSignal();
      let parsed = null;
      try { parsed = JSON.parse(stdout); } catch (_) {}
      if (parsed && parsed.is_error === false && typeof parsed.result === 'string') {
        return resolve(parsed.result);
      }
      const detail = (parsed && parsed.result) || stderr.trim() || `claude exited with code ${code}`;
      reject(new Error(detail));
    });
  });
}

async function runOnce(model, text, signal, opts = {}, retry = 1) {
  try {
    return await spawnOneShot(model, text, signal, opts);
  } catch (e) {
    // Don't retry once aborted (timeout) or on an auth failure — both just fail
    // again the same way and waste a round-trip.
    if (retry > 0 && !(signal && signal.aborted) && !looksLikeAuthError((e && e.message) || e)) {
      return runOnce(model, text, signal, opts, retry - 1);
    }
    throw e;
  }
}

// Run a one-shot with a hard deadline; on expiry, abort (which kills the child)
// and surface a clean timeout error instead of a "claude exited" message.
async function runWithTimeout(model, text, ms, opts = {}) {
  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => controller.abort();
  if (opts.signal) opts.signal.addEventListener('abort', onExternalAbort, { once: true });
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, ms);
  try {
    return await runOnce(model, text, controller.signal, opts);
  } catch (e) {
    if (timedOut) throw new Error(`request timed out after ${ms}ms`);
    throw e;
  } finally {
    clearTimeout(timer);
    if (opts.signal) opts.signal.removeEventListener('abort', onExternalAbort);
  }
}

let codexRunId = 0;
function spawnCodexOneShot(text, signal, opts = {}) {
  const outputFile = path.join(CODEX_WORKDIR, `result-${process.pid}-${++codexRunId}.json`);
  TEMP_FILES.push(outputFile);
  const schemaFile = opts.webSearch ? CODEX_WEB_SCHEMA : CODEX_FAST_SCHEMA;
  const args = [
    'exec',
    '--ephemeral',                 // never persist transcripts/session history locally
    '--ignore-user-config',        // do not load plugins or user MCP/config
    '--ignore-rules',              // do not load project/user execpolicy rules
    '--skip-git-repo-check',
    '--sandbox', 'read-only',
    '--model', CODEX_MODEL,
    '--disable', 'shell_tool',
    '--disable', 'unified_exec',
    '-c', `model_reasoning_effort="${CODEX_REASONING_EFFORT}"`,
    '-c', `web_search="${opts.webSearch ? 'live' : 'disabled'}"`,
    '-c', 'mcp_servers={}',
    '--output-schema', schemaFile,
    '--output-last-message', outputFile,
    '--json',
    '--color', 'never',
    '-C', CODEX_WORKDIR,
    '-',                            // prompt arrives on stdin, never as a shell argument
  ];

  return new Promise((resolve, reject) => {
    let child;
    let stdout = '', stderr = '', eventBuffer = '', lastAgentMessage = '';
    let sawWebSearch = false;
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      try { fs.unlinkSync(outputFile); } catch (_) {}
      const tracked = TEMP_FILES.indexOf(outputFile);
      if (tracked >= 0) TEMP_FILES.splice(tracked, 1);
      fn(value);
    };
    try {
      child = spawn(CODEX_BIN, args, {
        cwd: CODEX_WORKDIR,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        env: minimalCodexEnv(),
        windowsHide: true,
      });
      CHILDREN.add(child);
    } catch (e) {
      finish(reject, e);
      return;
    }

    const onAbort = () => killProcessTree(child);
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    const cleanupSignal = () => {
      if (signal) { try { signal.removeEventListener('abort', onAbort); } catch (_) {} }
    };

    const consumeEventLine = (line) => {
      if (!line.trim()) return;
      let event;
      try { event = JSON.parse(line); } catch (_) { return; }
      const item = event && event.item;
      if ((event.type === 'item.started' || event.type === 'item.completed') && item?.type === 'web_search') {
        sawWebSearch = true;
      }
      if (event.type === 'item.completed' && item?.type === 'agent_message' && typeof item.text === 'string') {
        lastAgentMessage = item.text.trim();
      }
    };
    child.stdout.on('data', (c) => {
      const chunk = c.toString('utf8');
      stdout += chunk;
      if (stdout.length > 1000000) stdout = stdout.slice(-1000000);
      eventBuffer += chunk;
      let newline;
      while ((newline = eventBuffer.indexOf('\n')) >= 0) {
        consumeEventLine(eventBuffer.slice(0, newline));
        eventBuffer = eventBuffer.slice(newline + 1);
      }
      if (eventBuffer.length > 1000000) eventBuffer = eventBuffer.slice(-1000000);
    });
    child.stderr.on('data', (c) => {
      stderr += c.toString('utf8');
      if (stderr.length > 12000) stderr = stderr.slice(-12000);
    });
    child.on('error', (e) => {
      CHILDREN.delete(child);
      cleanupSignal();
      finish(reject, e);
    });
    child.on('exit', (code) => {
      CHILDREN.delete(child);
      cleanupSignal();
      if (eventBuffer.trim()) consumeEventLine(eventBuffer);
      let result = '';
      try { result = fs.readFileSync(outputFile, 'utf8').trim(); } catch (_) {}
      if (!result) result = lastAgentMessage;
      if (code === 0 && opts.webSearch && !sawWebSearch) {
        finish(reject, new Error('Codex grounded pass completed without live web search'));
        return;
      }
      if (code === 0 && result) {
        try {
          const parsed = JSON.parse(result);
          // Codex structured output requires an object root. Unwrap it so the
          // extension keeps receiving the raw array expected from Anthropic.
          if (!parsed || !Array.isArray(parsed.results)) throw new Error('missing results array');
          finish(resolve, JSON.stringify(parsed.results));
        } catch (_) {
          finish(reject, new Error('Codex returned invalid structured JSON'));
        }
        return;
      }
      finish(reject, new Error(stderr.trim() || `codex exited with code ${code}`));
    });
    const toolPolicy = opts.webSearch
      ? 'Use only the built-in live web search tool for evidence. Do not use shell, filesystem, patch, MCP, plugins, or subagents.'
      : 'Do not use web search, shell, filesystem, patch, MCP, plugins, or subagents.';
    const codexPrompt = [
      toolPolicy,
      'The output schema wraps the requested JSON array in an object: return {"results": [...]} and no prose.',
      text,
    ].join('\n\n');
    try { child.stdin.end(codexPrompt, 'utf8'); }
    catch (e) { killProcessTree(child); finish(reject, e); }
  });
}

async function runCodexWithTimeout(text, ms, opts = {}) {
  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => controller.abort();
  if (opts.signal) opts.signal.addEventListener('abort', onExternalAbort, { once: true });
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, ms);
  try {
    return await spawnCodexOneShot(text, controller.signal, opts);
  } catch (e) {
    if (timedOut) throw new Error(`request timed out after ${ms}ms`);
    throw e;
  } finally {
    clearTimeout(timer);
    if (opts.signal) opts.signal.removeEventListener('abort', onExternalAbort);
  }
}

// Extract the user text from an Anthropic-style messages array.
function extractUser(messages) {
  if (!Array.isArray(messages)) return '';
  const last = [...messages].reverse().find((m) => m.role === 'user') || messages[messages.length - 1];
  if (!last) return '';
  const c = last.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((p) => (typeof p === 'string' ? p : p.text || '')).join('\n');
  return '';
}

// ── HTTP server ────────────────────────────────────────────────────────────────
let inflight = 0; // requests currently being served (reported by /health)
const providerStatus = {
  claude: { ok: null, message: 'not checked' },
  codex: { ok: null, message: 'not checked' },
};

function requestOriginAllowed(req) {
  const origin = req.headers.origin;
  // Browser calls must originate from an extension page. Requests without an
  // Origin remain available to local diagnostics such as curl/PowerShell.
  return !origin || /^chrome-extension:\/\/[a-p]{32}$/i.test(origin);
}

const server = http.createServer((req, res) => {
  const origin = req.headers.origin;
  const clientController = new AbortController();
  req.on('aborted', () => clientController.abort());
  res.on('close', () => {
    if (!res.writableEnded) clientController.abort();
  });
  if (!requestOriginAllowed(req)) {
    res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: { message: 'origin not allowed' } }));
    return;
  }
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
  // Required for extension → loopback Private Network Access preflights.
  res.setHeader('Access-Control-Allow-Private-Network', 'true');

  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  const pathname = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`).pathname;
  if (req.method === 'GET' && pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      ok: true, mode: 'one-shot', inflight, max_inflight: MAX_INFLIGHT,
      providers: {
        claude: { bin: CLAUDE_BIN, ...providerStatus.claude },
        codex: {
          bin: CODEX_BIN, model: CODEX_MODEL,
          reasoning_effort: CODEX_REASONING_EFFORT, ...providerStatus.codex,
        },
      },
    }));
    return;
  }

  if (req.method !== 'POST' || pathname !== '/v1/messages') {
    res.writeHead(404); res.end('not found'); return;
  }
  let body = '';
  let tooLarge = false;
  req.on('data', (c) => {
    body += c;
    if (body.length > 5e6 && !tooLarge) {
      tooLarge = true;
      res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: 'request body too large' } }));
      req.destroy();
    }
  });
  req.on('end', async () => {
    if (tooLarge) return; // already responded
    if (inflight >= MAX_INFLIGHT) {
      res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: 'bridge concurrency limit reached; retry shortly' } }));
      return;
    }
    inflight++; // reserve the slot synchronously before the first await
    const t0 = Date.now();
    try {
      const payload = JSON.parse(body || '{}');
      const provider = payload.provider || 'codex';
      if (provider !== 'codex' && provider !== 'claude') throw new Error('unsupported provider');
      const model = provider === 'codex' ? CODEX_MODEL : mapModel(payload.model);
      const system = typeof payload.system === 'string' ? payload.system : '';
      const user = extractUser(payload.messages);
      if (!user.trim()) throw new Error('messages must contain a non-empty user prompt');
      // Both one-shot CLIs receive a single instruction stream. Strong output
      // schemas and disabled local Codex tools reduce prompt-injection impact.
      const text = (system ? `${system}

--- USER INPUT ---

` : '') + user;

      // Enable native web search when asked — either an explicit `web_search`
      // flag or an Anthropic-style `tools` array carrying a web_search tool.
      const webSearch = payload.web_search === true ||
        (Array.isArray(payload.tools) &&
          payload.tools.some((tl) => /web[_-]?search/i.test((tl && (tl.type || tl.name)) || '')));

      const runOptions = { webSearch, signal: clientController.signal };
      const result = provider === 'codex'
        ? await runCodexWithTimeout(text, REQ_TIMEOUT, runOptions)
        : await runWithTimeout(model, text, REQ_TIMEOUT, runOptions);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ content: [{ type: 'text', text: result }] }));
      log(`${provider}/${model}${webSearch ? ' +web' : ''}  ${Date.now() - t0}ms  ${result.length}c`);
    } catch (e) {
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: { message: String((e && e.message) || e) } }));
      }
      log(`ERROR  ${Date.now() - t0}ms  ${(e && e.message) || e}`);
    } finally {
      inflight--;
    }
  });
});

function log(msg) {
  const ts = new Date().toISOString().slice(11, 19);
  process.stdout.write(`[${ts}] ${msg}\n`);
}

// ── Startup / self-check ──────────────────────────────────────────────────────
function looksLikeAuthError(m) {
  return /401|403|unauthor|forbidden|expired|invalid[_\s-]*token|token[_\s-]*invalid|authenticat|not\s+logged|setup-token|api[_\s-]*key|oauth|credential/i
    .test(String(m || ''));
}

function verifyCodexLogin() {
  return new Promise((resolve) => {
    let child;
    let output = '';
    try {
      child = spawn(CODEX_BIN, ['login', 'status'], {
        cwd: CODEX_WORKDIR, stdio: ['ignore', 'pipe', 'pipe'], shell: false,
        env: minimalCodexEnv(), windowsHide: true,
      });
      CHILDREN.add(child);
    } catch (e) {
      providerStatus.codex = { ok: false, message: (e && e.message) || String(e) };
      resolve(false);
      return;
    }
    const timer = setTimeout(() => killProcessTree(child), 15000);
    child.stdout.on('data', c => { output += c.toString('utf8'); });
    child.stderr.on('data', c => { output += c.toString('utf8'); });
    child.on('error', (e) => {
      clearTimeout(timer); CHILDREN.delete(child);
      providerStatus.codex = { ok: false, message: e.message };
      resolve(false);
    });
    child.on('exit', (code) => {
      clearTimeout(timer); CHILDREN.delete(child);
      const message = output.trim().slice(-300) || `codex exited with code ${code}`;
      const ok = code === 0 && /logged in using chatgpt/i.test(output);
      providerStatus.codex = { ok, message };
      log(ok
        ? `✓ Codex auth OK — ChatGPT subscription ready (${CODEX_MODEL}, reasoning ${CODEX_REASONING_EFFORT}).`
        : `✗ Codex auth check failed: ${message}`);
      resolve(ok);
    });
  });
}

function verifyClaudeLogin() {
  return new Promise((resolve) => {
    let child;
    let output = '';
    try {
      child = spawn(CLAUDE_BIN, ['auth', 'status', '--json'], {
        cwd: WORKDIR, stdio: ['ignore', 'pipe', 'pipe'], shell: NEEDS_SHELL,
        env: process.env, windowsHide: true,
      });
      CHILDREN.add(child);
    } catch (e) {
      providerStatus.claude = { ok: false, message: (e && e.message) || String(e) };
      resolve(false);
      return;
    }
    const timer = setTimeout(() => killProcessTree(child), 15000);
    child.stdout.on('data', c => { output += c.toString('utf8'); });
    child.stderr.on('data', c => { output += c.toString('utf8'); });
    child.on('error', (e) => {
      clearTimeout(timer); CHILDREN.delete(child);
      providerStatus.claude = { ok: false, message: e.message };
      resolve(false);
    });
    child.on('exit', (code) => {
      clearTimeout(timer); CHILDREN.delete(child);
      let loggedIn = false;
      try { loggedIn = JSON.parse(output).loggedIn === true; } catch (_) {}
      const ok = code === 0 && loggedIn;
      providerStatus.claude = { ok, message: ok ? 'authenticated' : 'not logged in' };
      log(ok ? '✓ Claude auth OK.' : '✗ Claude auth check failed — run `claude auth login`.');
      resolve(ok);
    });
  });
}

// Codex is the default local provider. Do not launch/check Claude unless the
// user explicitly requests `check claude`.
async function bootstrap() {
  await verifyCodexLogin();
}


const [CMD, CHECK_PROVIDER = 'codex'] = process.argv.slice(2);

if (CMD === 'check' || CMD === 'verify') {
  const checks = CHECK_PROVIDER === 'claude' ? [verifyClaudeLogin()] : [verifyCodexLogin()];
  Promise.all(checks)
    .then(results => { cleanupTempFiles(); process.exit(results.every(Boolean) ? 0 : 1); })
    .catch(e => { console.error((e && e.message) || e); cleanupTempFiles(); process.exit(1); });
} else {
  server.listen(PORT, HOST, () => {
    log(`InTruth bridge listening on http://${HOST}:${PORT}`);
    log(`codex bin: ${CODEX_BIN}   model: ${CODEX_MODEL}   reasoning: ${CODEX_REASONING_EFFORT}`);
    log(`mode: one-shot   max concurrent: ${MAX_INFLIGHT}`);
    bootstrap(); // verify both local subscriptions
  });
}

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) { process.exit(1); return; }
  shuttingDown = true;
  log(`shutting down… (${signal})`);
  try { server.close(); } catch (_) {}

  const children = [...CHILDREN];
  const exits = children.map(child => new Promise(resolve => {
    if (child.exitCode !== null) resolve();
    else {
      child.once('exit', resolve);
      child.once('error', resolve);
    }
  }));
  for (const child of children) killProcessTree(child);
  await Promise.race([
    Promise.allSettled(exits),
    new Promise(resolve => setTimeout(resolve, 4000)),
  ]);

  cleanupTempFiles();
  process.exit(0);
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  try { process.on(sig, () => { shutdown(sig).catch(() => process.exit(1)); }); } catch (_) {}
}
