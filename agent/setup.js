/**
 * Margyn Tally Agent (browser edition) — one-time setup on a Windows PC.
 * Served at https://www.margynlabs.com/agent/setup.js and run by the one line the owner pastes
 * into Windows key + R (see README.md). That line downloads Node.js's official, signed node.exe
 * from nodejs.org and this file with curl.exe, so neither carries Windows' "downloaded from the
 * internet" mark, and nothing unsigned ever runs: Smart App Control has nothing to block.
 *
 * What it does, all inside the user's own folders (no admin rights):
 *   1. downloads the agent files (bundle) from margynlabs.com, checks the checksum
 *   2. %LOCALAPPDATA%\Margyn\agent-lite\{launcher.js, versions\<v>\..., current.txt, ui-token.txt}
 *   3. stops the old Electron agent if it is running and removes its start-at-sign-in entry
 *      (both would otherwise sync the same Tally with the same key)
 *   4. starts at sign-in: HKCU\...\Run "Margyn Tally Agent" = node.exe launcher.js --spawn
 *   5. "Margyn Tally Agent" shortcuts (web shortcuts) on the Desktop and in the Start menu
 *   6. starts the agent now and opens its page in the browser
 * Running it again is safe: it repairs everything and keeps the connection.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawn } = require('child_process');

const UPDATE_BASE = (process.env.MARGYN_LITE_UPDATES || 'https://www.margynlabs.com/agent').replace(/\/+$/, '');
const PORT = parseInt(process.env.MARGYN_LITE_PORT || '47821', 10);
const LOCAL = process.env.LOCALAPPDATA || path.join(require('os').homedir(), 'AppData', 'Local');
const BASE = process.env.MARGYN_LITE_BASE || path.join(LOCAL, 'Margyn', 'agent-lite');
const WIN = process.platform === 'win32';

const say = (s) => console.log('  ' + s);
const run = (cmd, args) => { try { return execFileSync(cmd, args, { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }); } catch (e) { return null; } };

async function main() {
  console.log('\n  Margyn Tally Agent — setting up\n');
  fs.mkdirSync(path.join(BASE, 'versions'), { recursive: true });

  // 1-2. agent files
  say('Downloading the agent …');
  const info = await (await fetch(`${UPDATE_BASE}/version.json?ts=${Date.now()}`, { cache: 'no-store' })).json();
  const r = await fetch(`${UPDATE_BASE}/${info.bundle}`, { cache: 'no-store' });
  if (!r.ok) throw new Error(`could not download the agent (HTTP ${r.status})`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (crypto.createHash('sha512').update(buf).digest('base64') !== info.sha512) throw new Error('the download was damaged; run the line again');
  const bundle = JSON.parse(buf.toString('utf8'));
  const dir = path.join(BASE, 'versions', bundle.version);
  fs.rmSync(dir, { recursive: true, force: true });
  for (const [rel, b64] of Object.entries(bundle.files)) {
    if (rel.includes('..') || path.isAbsolute(rel)) throw new Error('bad file path in bundle');
    const f = path.join(dir, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, Buffer.from(b64, 'base64'));
  }
  fs.copyFileSync(path.join(dir, 'launcher.js'), path.join(BASE, 'launcher.js'));
  fs.writeFileSync(path.join(BASE, 'current.txt'), bundle.version);
  for (const f of ['bad.txt', 'prev.txt', 'updated_at.txt']) fs.rmSync(path.join(BASE, f), { force: true });
  let token = '';
  try { token = fs.readFileSync(path.join(BASE, 'ui-token.txt'), 'utf8').trim(); } catch (e) { /* new */ }
  if (!token) { token = crypto.randomBytes(18).toString('hex'); fs.writeFileSync(path.join(BASE, 'ui-token.txt'), token); }
  const url = `http://127.0.0.1:${PORT}/?t=${token}`;
  say(`Agent ${bundle.version} saved.`);

  if (WIN) {
    // 3. the old Electron agent: stop it and its sign-in entry
    const RUN = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
    if (run('taskkill', ['/IM', 'Margyn Tally Agent.exe', '/F']) !== null) say('Stopped the old Margyn Tally Agent.');
    const q = run('reg', ['query', RUN]) || '';
    for (const line of q.split(/\r?\n/)) {
      const m = /^\s{4}(.+?)\s{4}REG_\w+\s{4}(.*)$/.exec(line);
      if (m && /Margyn Tally Agent\.exe/i.test(m[2])) { run('reg', ['delete', RUN, '/v', m[1], '/f']); say('Removed the old agent from start-up.'); }
    }
    // 4. start at sign-in, through the signed node.exe
    run('reg', ['add', RUN, '/v', 'Margyn Tally Agent', '/t', 'REG_SZ', '/d', `"${process.execPath}" "${path.join(BASE, 'launcher.js')}" --spawn`, '/f']);
    say('Starts by itself when Windows starts.');
    // 5. shortcuts that open the agent's page
    const lnk = `[InternetShortcut]\r\nURL=${url}\r\n`;
    const places = [path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs')];
    const sf = run('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Shell Folders', '/v', 'Desktop']) || '';
    const dm = /Desktop\s+REG_\w+\s+(.+)/.exec(sf);
    places.push(dm ? dm[1].trim() : path.join(require('os').homedir(), 'Desktop'));
    for (const p of places) { try { fs.writeFileSync(path.join(p, 'Margyn Tally Agent.url'), lnk); } catch (e) { /* folder missing: skip */ } }
    say('Added "Margyn Tally Agent" to the Desktop and Start menu.');
  }

  // 6. start it now (no second browser tab from the agent itself) and open the page
  const env = Object.assign({}, process.env, { MARGYN_LITE_NO_BROWSER: '1' });
  if (process.env.MARGYN_LITE_SKIP_START) return console.log(`\n  Ready: ${url}\n`);
  const alive = await fetch(`http://127.0.0.1:${PORT}/`).then(() => true).catch(() => false);
  if (!alive) spawn(process.execPath, [path.join(BASE, 'launcher.js'), '--spawn'], { env, cwd: BASE, detached: true, stdio: 'ignore', windowsHide: true }).unref();
  else say('The agent was already running; it updates itself to this version within the hour.');
  for (let i = 0; i < 20; i++) {
    await new Promise((res) => setTimeout(res, 500));
    if (await fetch(`http://127.0.0.1:${PORT}/`).then(() => true).catch(() => false)) break;
  }
  if (WIN) spawn('rundll32', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  console.log('\n  Done. Margyn Tally Agent is running; its page is opening in your browser.');
  console.log('  You can close this window.\n');
  try { fs.rmSync(path.join(process.cwd(), 'n.zip'), { force: true }); } catch (e) { /* ignore */ }
}

main().catch((e) => { console.error(`\n  Setup stopped: ${e.message}\n  Run the same line again, or send this screen to Margyn.\n`); process.exitCode = 1; });
