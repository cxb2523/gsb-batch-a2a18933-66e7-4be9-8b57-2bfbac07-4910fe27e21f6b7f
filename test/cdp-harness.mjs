// ---------------------------------------------------------------------------
// Minimal Chrome DevTools Protocol driver — Node 24 has global WebSocket and
// fetch, so this needs no installed packages. It launches headless Chrome with
// a temp profile, opens a test page, and evaluates assertions in-page.
//
// Launch hardening: on a busy machine Chrome can reject the debug port on the
// first attempt (a transient directory lock). launchChrome() therefore retries
// with a brand-new profile and an EBUSY-tolerant port-file read. Every
// launched browser is tracked by its own child-process handle; dispose() kills
// only that handle, never Chrome processes by name.
// ---------------------------------------------------------------------------

import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServer } from 'node:http';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_BIN
  || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

let msgId = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class CdpSession {
  constructor(ws) {
    this.ws = ws;
    this.pending = new Map();
    this.eventHandlers = [];
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const fn of this.eventHandlers) fn(msg);
      }
    });
  }

  send(method, params = {}) {
    const id = ++msgId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  onEvent(fn) { this.eventHandlers.push(fn); }

  async evaluate(expression, awaitPromise = true) {
    const res = await this.send('Runtime.evaluate', {
      expression, awaitPromise, returnByValue: true,
      timeout: 30000,
    });
    if (res.exceptionDetails) {
      const e = res.exceptionDetails.exception?.description || JSON.stringify(res.exceptionDetails);
      throw new Error('page error: ' + e);
    }
    return res.result.value;
  }

  async navigate(url) {
    await this.send('Page.enable');
    await this.send('Runtime.enable');
    const loaded = new Promise((res) => {
      const handler = (msg) => {
        if (msg.method === 'Page.loadEventFired') {
          this.eventHandlers.splice(this.eventHandlers.indexOf(handler), 1);
          res();
        }
      };
      this.eventHandlers.push(handler);
    });
    await this.send('Page.navigate', { url });
    await loaded;
  }

  close() {
    try { this.ws.close(); } catch { /* already closed */ }
  }
}

export async function startStaticServer(root = ROOT) {
  const types = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css',
    '.json': 'application/json',
    '.png': 'image/png',
  };
  const server = createServer(async (req, res) => {
    const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    const full = join(root, path === '/' ? '/index.html' : path);
    try {
      const body = await readFile(full);
      res.writeHead(200, {
        'Content-Type': types[full.slice(full.lastIndexOf('.'))] || 'application/octet-stream',
      });
      res.end(body);
    } catch {
      res.writeHead(404); res.end('not found');
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}/`,
    stop: () => new Promise((r) => server.close(r)),
  };
}

function readPortFile(file) {
  // Chrome briefly holds DevToolsActivePort exclusively; retry the read.
  for (let i = 0; i < 20; i++) {
    try {
      const txt = readFileSync(file, 'utf8');
      const port = txt.split(/\r?\n/)[0].trim();
      if (port) return port;
    } catch (e) {
      if (e.code !== 'EBUSY' && e.code !== 'EPERM' && e.code !== 'ENOENT') throw e;
    }
  }
  return null;
}

async function attemptLaunch() {
  const profile = await mkdtemp(join(tmpdir(), 'jhgrid-cdp-'));
  const chrome = spawn(CHROME, [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--no-first-run',
    '--disable-extensions',
    '--disable-background-networking',
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    '--window-size=1280,900',
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  let stderr = '';
  chrome.stderr.on('data', (d) => { stderr += d; });
  const portFile = join(profile, 'DevToolsActivePort');
  const deadline = Date.now() + 20000;
  let port = null;
  while (Date.now() < deadline) {
    await sleep(200);
    if (chrome.exitCode !== null) break;          // browser died early
    port = readPortFile(portFile);
    if (port) break;
  }
  if (!port) {
    try { chrome.kill(); } catch { /* ignore */ }
    await new Promise((r) => chrome.on('exit', r));
    await rm(profile, { recursive: true, force: true });
    const reason = stderr.includes('non-default data directory')
      ? 'debug-port rejected (transient profile lock)'
      : 'no DevToolsActivePort';
    throw new Error(reason);
  }

  const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const page = list.find((t) => t.type === 'page');
  if (!page) throw new Error('no page target');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, rej) => {
    ws.addEventListener('open', r, { once: true });
    ws.addEventListener('error', rej, { once: true });
  });
  return { chrome, profile, ws };
}

export async function launchChrome() {
  let lastErr;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const { chrome, profile, ws } = await attemptLaunch();
      const session = new CdpSession(ws);
      await session.send('Target.setDiscoverTargets', { discover: true });
      return {
        session,
        dispose: async () => {
          try { session.close(); } catch { /* ignore */ }
          // Only the process handle this harness spawned. Never a name-based kill.
          try { chrome.kill(); } catch { /* ignore */ }
          await new Promise((r) => chrome.on('exit', r)).catch(() => {});
          // Windows may briefly still hold Session Storage files after exit;
          // retry the profile removal rather than treating the lock as fatal.
          for (let i = 0; i < 5; i++) {
            try { await rm(profile, { recursive: true, force: true }); return; }
            catch (e) { if (e.code !== 'EBUSY' && e.code !== 'EPERM' && e.code !== 'ENOTEMPTY') throw e; }
            await sleep(300);
          }
        },
      };
    } catch (err) {
      lastErr = err;
      await sleep(800 * attempt); // backoff before retrying with a fresh profile
    }
  }
  throw new Error('launchChrome failed after retries: ' + lastErr.message);
}

export async function writeTestPage(name, body) {
  const dir = join(ROOT, 'test', 'generated');
  const html = `<!doctype html><html><head><meta charset="utf-8"></head>
<body style="margin:0">
<div id="grid" style="width:760px;height:420px"></div>
<script type="module">
${body}
</script></body></html>`;
  const file = join(dir, name);
  await writeFile(file, html, 'utf8');
  return '/test/generated/' + name;
}

export { pathToFileURL };
