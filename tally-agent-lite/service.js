/**
 * Margyn Tally Agent (browser edition) — the service. Same sync engine as the Electron agent
 * (tally-agent/*.js, copied next to this file), with its screen as a page on this PC only:
 *   http://127.0.0.1:47821/?t=<token>
 * Runs under Node.js's signed node.exe, started by launcher.js. See launcher.js for why.
 *
 * The page talks to /api/* with the token from ui-token.txt (written by setup.js); requests
 * must come to 127.0.0.1/localhost on this port, so other websites can't drive it.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');

const HERE = __dirname;                                  // ...\agent-lite\versions\<v>
const BASE = process.env.MARGYN_LITE_BASE || path.resolve(HERE, '..', '..');
const PORT = parseInt(process.env.MARGYN_LITE_PORT || '47821', 10);
const UPDATE_BASE = (process.env.MARGYN_LITE_UPDATES || 'https://www.margynlabs.com/agent').replace(/\/+$/, '');

const agent = require('./tally-agent/agent.js');
const config = require('./tally-agent/config.js');
const cloud = require('./tally-agent/cloud.js');
const tally = require('./tally-agent/tallyClient.js');

const VERSION = agent.AGENT_VERSION;
const read = (f) => { try { return fs.readFileSync(path.join(BASE, f), 'utf8').trim(); } catch (e) { return ''; } };
const TOKEN = read('ui-token.txt') || (() => { const t = crypto.randomBytes(18).toString('hex'); fs.writeFileSync(path.join(BASE, 'ui-token.txt'), t); return t; })();
const UI_URL = `http://127.0.0.1:${PORT}/?t=${TOKEN}`;

/* ---------------- state + log ---------------- */
const state = { syncing: false, lastSyncAt: null, lastSyncCount: null, lastSyncError: null, keyRejected: false, updating: null };
const logs = [];
function addLog(msg) {
  const entry = { ts: Date.now(), msg: String(msg) };
  logs.push(entry); if (logs.length > 200) logs.shift();
  console.log(`[${new Date(entry.ts).toISOString()}] ${entry.msg}`);
}
if (agent.setLogger) agent.setLogger(addLog);

function displayState() {
  const cfg = config.load();
  return {
    version: VERSION, edition: 'browser',
    paired: !!cfg.installKey && !state.keyRejected, keyRejected: state.keyRejected,
    company: cfg.company || '', tallyHost: cfg.tallyHost, tallyPort: cfg.tallyPort, intervalMinutes: cfg.intervalMinutes,
    syncing: state.syncing, lastSyncAt: state.lastSyncAt, lastSyncCount: state.lastSyncCount, lastSyncError: state.lastSyncError,
    updating: state.updating, logs: logs.slice(-60)
  };
}

/* ---------------- Windows facts in diagnostics ---------------- */
let windowsInfo = { edition: 'browser', node: process.version };
if (process.platform === 'win32') {
  execFile('reg', ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\CI\\Policy', '/v', 'VerifiedAndReputablePolicyState'], { timeout: 5000, windowsHide: true }, (err, out) => {
    const m = !err && /VerifiedAndReputablePolicyState\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(out || '');
    const v = m ? parseInt(m[1], 16) : null;
    windowsInfo = Object.assign({}, windowsInfo, { build: require('os').release(), smart_app_control: v === 1 ? 'on' : v === 2 ? 'evaluation' : v === 0 ? 'off' : 'not_found' });
  });
}
const sendHealth = cloud.health;
cloud.health = (base, key, payload) => sendHealth(base, key, Object.assign({}, payload, { windows: windowsInfo }));

/* ---------------- sync (same rules as the Electron agent) ---------------- */
async function doSync() {
  if (state.syncing) return;
  const cfg = config.load();
  if (!cfg.installKey) { addLog('Not connected yet. Type the pairing code from Margyn.'); return; }
  state.syncing = true;
  addLog(`Syncing from Tally at ${cfg.tallyHost}:${cfg.tallyPort} …`);
  try {
    const result = await agent.runFullSync(cfg, { dryRun: false });
    const led = result && result.ledgers;
    const count = (led && (led.received ?? led.upserted)) ?? null;
    Object.assign(state, { lastSyncAt: Date.now(), lastSyncCount: count, lastSyncError: null, keyRejected: false });
    const v = result && result.vouchers;
    const vtxt = !v ? 'no vouchers' : v.error ? 'vouchers skipped' : v.mode === 'unchanged' ? 'vouchers up to date' : `${v.received} vouchers`;
    addLog(`Sync complete — ${count == null ? '?' : count} ledgers, ${vtxt}.`);
  } catch (e) {
    state.lastSyncError = e.message;
    if (e.code === 'unauthorized') {
      // Keep the key and keep retrying: the server also answers 401 when its own lookup fails.
      if (!state.keyRejected) openPage(); // show the code screen once, the moment it happens
      state.keyRejected = true;
      addLog("Margyn did not accept this computer's key. Type a new pairing code to reconnect.");
    } else addLog(`Sync failed: ${e.message}`);
  } finally { state.syncing = false; }
}
let timer = null;
function startLoop() {
  if (timer) clearInterval(timer);
  const cfg = config.load();
  timer = setInterval(doSync, Math.max(1, cfg.intervalMinutes || 15) * 60 * 1000);
}

/* ---------------- self-update: new files only, never a new program ---------------- */
async function getJson(url) {
  const r = await fetch(url, { cache: 'no-store' });
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
  return r.json();
}
async function checkUpdate(reason) {
  if (state.updating) return;
  try {
    const info = await getJson(`${UPDATE_BASE}/version.json?ts=${Date.now()}`);
    if (!info || !info.version || agent.compareVersions(info.version, VERSION) <= 0) return;
    if (read('bad.txt') === info.version) return; // this version already failed here and was rolled back
    state.updating = info.version;
    addLog(`Getting update ${info.version}${reason ? ' (' + reason + ')' : ''} …`);
    const r = await fetch(`${UPDATE_BASE}/${info.bundle}`, { cache: 'no-store' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const buf = Buffer.from(await r.arrayBuffer());
    const sha = crypto.createHash('sha512').update(buf).digest('base64');
    if (sha !== info.sha512) throw new Error('download did not match its checksum');
    const bundle = JSON.parse(buf.toString('utf8'));
    if (bundle.version !== info.version) throw new Error('bundle version mismatch');
    const dir = path.join(BASE, 'versions', info.version);
    const tmp = dir + '.part';
    fs.rmSync(tmp, { recursive: true, force: true });
    for (const [rel, b64] of Object.entries(bundle.files)) {
      if (rel.includes('..') || path.isAbsolute(rel)) throw new Error('bad file path in bundle');
      const f = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, Buffer.from(b64, 'base64'));
    }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(tmp, dir);
    while (state.syncing) await new Promise((res) => setTimeout(res, 5000)); // never cut a sync in half
    fs.writeFileSync(path.join(BASE, 'prev.txt'), VERSION);
    fs.writeFileSync(path.join(BASE, 'updated_at.txt'), String(Date.now()));
    fs.writeFileSync(path.join(BASE, 'current.txt'), info.version);
    addLog(`Update ${info.version} ready. Restarting the agent.`);
    setTimeout(() => process.exit(75), 500);
  } catch (e) {
    addLog(`Update skipped (${String(e.message).slice(0, 120)}).`);
    state.updating = null;
  }
}
let lastForced = 0;
if (cloud.onDirective) cloud.onDirective((d) => {
  if (!d) return;
  if (d.min_version && agent.compareVersions(VERSION, d.min_version) < 0 && Date.now() - lastForced > 30 * 60 * 1000) {
    lastForced = Date.now(); checkUpdate('Margyn asked for ' + d.min_version);
  }
  if (d.command && agent.applyCommand && agent.applyCommand(d.command)) setTimeout(doSync, 5000);
});

/* ---------------- the page ---------------- */
function body(req) {
  return new Promise((resolve) => { let b = ''; req.on('data', (c) => { b += c; if (b.length > 1e5) req.destroy(); }); req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch (e) { resolve({}); } }); });
}
function send(res, code, obj, type) {
  res.writeHead(code, { 'Content-Type': type || 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' });
  res.end(type ? obj : JSON.stringify(obj));
}
const okHost = (h) => h === `127.0.0.1:${PORT}` || h === `localhost:${PORT}`;
const server = http.createServer(async (req, res) => {
  try {
    if (!okHost(req.headers.host || '')) return send(res, 403, { error: 'forbidden' });
    const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
    if (req.method === 'GET' && url.pathname === '/') return send(res, 200, fs.readFileSync(path.join(HERE, 'ui.html'), 'utf8'), 'text/html; charset=utf-8');
    if (!url.pathname.startsWith('/api/')) return send(res, 404, { error: 'not_found' });
    const t = req.headers['x-margyn-token'] || '';
    if (t.length !== TOKEN.length || !crypto.timingSafeEqual(Buffer.from(t), Buffer.from(TOKEN))) return send(res, 401, { error: 'open this page from the Margyn Tally Agent shortcut' });
    if (req.method === 'GET' && url.pathname === '/api/state') return send(res, 200, displayState());
    if (req.method === 'POST' && url.pathname === '/api/sync') { doSync(); return send(res, 200, displayState()); }
    if (req.method === 'POST' && url.pathname === '/api/pair') {
      const { code, company } = await body(req);
      if (!code || !company) return send(res, 400, { ok: false, error: 'Enter both the pairing code and the company name.' });
      try {
        const out = await agent.performPair({ code: String(code).trim(), company: String(company).trim(), cfg: config.load(), onLog: addLog });
        Object.assign(state, { keyRejected: false, lastSyncError: null });
        startLoop(); setTimeout(doSync, 1000);
        return send(res, 200, { ok: true, company: out.company_name || company });
      } catch (e) { addLog(`Pairing failed: ${e.message}`); return send(res, 200, { ok: false, error: e.message }); }
    }
    if (req.method === 'POST' && url.pathname === '/api/settings') {
      const p = await body(req); const clean = {};
      if (typeof p.tallyHost === 'string' && p.tallyHost.trim()) clean.tallyHost = p.tallyHost.trim();
      if (p.tallyPort) clean.tallyPort = parseInt(p.tallyPort, 10);
      if (p.intervalMinutes) clean.intervalMinutes = parseInt(p.intervalMinutes, 10);
      config.save(clean); addLog('Settings saved.'); startLoop();
      return send(res, 200, displayState());
    }
    if (req.method === 'POST' && url.pathname === '/api/test') {
      const cfg = config.load();
      const r = await tally.testConnection({ host: cfg.tallyHost, port: cfg.tallyPort, timeoutMs: 3000 });
      addLog(r.reachable ? `Tally answers on ${cfg.tallyHost}:${cfg.tallyPort}.` : `Nothing answers on ${cfg.tallyHost}:${cfg.tallyPort}. In Tally: F1 → Settings → Connectivity → TallyPrime acts as Both, port ${cfg.tallyPort}.`);
      return send(res, 200, r);
    }
    return send(res, 404, { error: 'not_found' });
  } catch (e) { return send(res, 500, { error: e.message }); }
});

function openPage() {
  if (process.env.MARGYN_LITE_NO_BROWSER) return;
  // rundll32 hands the address to the default browser; no quoting games with cmd's start.
  if (process.platform === 'win32') spawn('rundll32', ['url.dll,FileProtocolHandler', UI_URL], { windowsHide: true, detached: true, stdio: 'ignore' }).unref();
  else if (process.platform === 'darwin') spawn('open', [UI_URL], { detached: true, stdio: 'ignore' }).unref();
}

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') { console.log('Another copy is already running.'); process.exit(3); }
  console.error(e); process.exit(1);
});
server.listen(PORT, '127.0.0.1', () => {
  addLog(`Margyn Tally Agent ${VERSION} (browser edition) started.`);
  const cfg = config.load();
  if (!cfg.installKey || process.env.MARGYN_LITE_OPEN) openPage();
  startLoop();
  if (cfg.installKey) setTimeout(doSync, 5000);
  setTimeout(() => checkUpdate(), 90 * 1000);
  setInterval(() => checkUpdate(), 3600 * 1000);
});

module.exports = { displayState, doSync, checkUpdate, UI_URL };
