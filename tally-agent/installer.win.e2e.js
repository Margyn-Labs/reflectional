// Windows only: the shipped 0.2.4 installer, then the new installer on top, against a fake Tally and a fake Margyn.
// Usage: node installer.win.e2e.js <old.exe> <new.exe>
const { spawn, spawnSync } = require('child_process');
const fs = require('fs'), http = require('http'), path = require('path');
const [oldExe, newExe] = process.argv.slice(2).map((p) => path.resolve(p));
const PC = process.env.COMPUTERNAME, REAL = process.env.USERNAME;
const CFG = path.join(process.env.APPDATA, 'Margyn', 'tally-agent.json');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let calls = [], n = 0, bad = 0, cut = false;
// Stands in front of the fake Tally on 9000; when `cut` is on, the ledger answer stops partway.
const front = http.createServer((q, s) => { let b = ''; q.on('data', (d) => (b += d)); q.on('end', () => {
  if (cut && /MargynLedgers/.test(b)) { s.writeHead(200, { 'Content-Length': '900000' }); s.write('<ENVELOPE>'); setTimeout(() => q.socket.destroy(), 200); return; }
  const r = http.request({ host: '127.0.0.1', port: 9500, method: 'POST' }, (m) => { s.writeHead(m.statusCode, m.headers); m.pipe(s); }); r.on('error', () => q.socket.destroy()); r.end(b); }); });
let forceId = null; const denied = new Set(); // keys Margyn has disconnected
const cloud = http.createServer((q, s) => { let b = ''; q.on('data', (d) => (b += d)); q.on('end', () => {
  const a = new URL(q.url, 'http://x').searchParams.get('action'); let j = {}; try { j = JSON.parse(b); } catch (e) { /* none */ }
  const now = new Date().toISOString(); calls.push({ a, kind: j.kind, v: j.agent_version, err: j.errors && j.errors.sync, rows: (j.rows || []).length, key: (q.headers.authorization || '').slice(7) });
  s.setHeader('content-type', 'application/json');
  if (denied.has(calls[calls.length - 1].key)) { s.statusCode = 401; return s.end(JSON.stringify({ error: 'unauthorized', message: 'Invalid or revoked install key.' })); }
  s.end(JSON.stringify(a === 'pair-complete' ? { install_id: (++n, forceId || 'i' + n), install_key: 'key' + n, company_name: j.companyName } : { ok: true, upserted: (j.rows || []).length, received: (j.rows || []).length, server_time: now, agent: { min_version: '0.2.4' } }));
}); });
const env = (user) => Object.assign({}, process.env, { USERNAME: user, USERDOMAIN: PC, MARGYN_API_BASE: 'http://127.0.0.1:8099' });
const sh = (c, a, e) => spawnSync(c, a, { env: e || process.env, encoding: 'utf8' });
const stop = () => { sh('taskkill', ['/F', '/T', '/IM', 'Margyn Tally Agent.exe']); };
const root = () => { const p = path.join(process.env.LOCALAPPDATA, 'Programs'); const d = fs.readdirSync(p).find((x) => fs.existsSync(path.join(p, x, 'Margyn Tally Agent.exe'))); return path.join(p, d); };
const version = () => { try { return JSON.parse(fs.readFileSync(path.join(root(), 'resources', 'tally-agent', 'package.json'))).version; } catch (e) { return null; } };
async function install(exe) { stop(); const before = version(), r = sh(exe, ['/S']); // the installer can return before it has finished copying
  for (let i = 0; i < 90 && (!version() || version() === before); i++) await wait(1000);
  await wait(4000); stop(); await wait(1500); const v = version(); console.log(`installed ${path.basename(exe)} exit ${r.status} -> agent ${v}`); return v; }
// Pair with the installed agent's own code (what its Pair button runs). Async, so the fake Margyn in this process can answer.
const pair = (user) => new Promise((done) => {
  const p = spawn(process.execPath, ['-e', `const a=require(process.argv[1]+'/agent.js'),c=require(process.argv[1]+'/config.js');a.performPair({code:'ABCD2345',company:'Margyn Labs',cfg:c.load(),onLog(){}}).then(()=>console.log('RESULT paired; key readable: '+(c.load().installKey||'NO')),e=>console.log('RESULT pairing error: '+e.message.slice(0,90)))`, path.join(root(), 'resources', 'tally-agent')], { env: env(user) });
  let o = ''; p.stdout.on('data', (d) => (o += d)); p.stderr.on('data', (d) => (o += d)); p.on('close', () => { const l = (o.match(/RESULT.*/) || [o.slice(-300)])[0]; console.log('  ' + l); done(l); });
});
async function run(user, secs) { calls = []; const p = spawn(path.join(root(), 'Margyn Tally Agent.exe'), ['--hidden'], { env: env(user), stdio: 'ignore' }); p.on('error', (e) => console.log('launch', e.message));
  const end = Date.now() + secs * 1000; while (Date.now() < end && !calls.some((c) => c.a === 'health')) await wait(500);
  stop(); await wait(1500); const k = calls.filter((c) => c.a !== 'pair-complete');
  console.log('  calls after launch: ' + (k.length ? `${k.length}; ` + [...new Set(k.map((c) => `${c.a}${c.kind ? ':' + c.kind : ''} key=${c.key}${c.v ? ' v' + c.v : ''}${c.err ? ' error: ' + c.err.slice(0, 80) : ''}`))].join(', ') : 'NONE')); return k; }
const check = (ok, t) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${t}`); if (!ok) bad++; };
(async () => {
  await new Promise((r) => cloud.listen(8099, '127.0.0.1', r));
  const tally = spawn(process.execPath, [path.join(__dirname, 'mock-tally.js')], { stdio: 'ignore', env: Object.assign({}, process.env, { MOCK_BOOK: 'demo', PORT: '9500', MOCK_SECOND: process.argv[4] === 'pairagain' ? 'Other Firm (2024-25-26)' : '' }) }); await wait(1500); await new Promise((r) => front.listen(9000, '127.0.0.1', r));
  const reset = () => { if (fs.existsSync(CFG)) { sh('icacls', [CFG, '/reset']); fs.unlinkSync(CFG); } };
  console.log(`PC name ${PC}, real user ${REAL}`);
  let k; const PART = process.argv[4] || 'stall';
  // --- hands-off routes: nobody touches the agent; the PC is only switched off and on (agent starts at sign-in with --hidden) ---
  const launch = (user) => spawn(path.join(root(), 'Margyn Tally Agent.exe'), ['--hidden'], { env: env(user || REAL), stdio: 'ignore' });
  const until = async (f, secs) => { const e = Date.now() + secs * 1000; while (Date.now() < e) { if (f()) return true; await wait(1000); } return false; };
  const setCfg = (patch) => { const c = JSON.parse(fs.readFileSync(CFG)); fs.writeFileSync(CFG, JSON.stringify(Object.assign(c, patch))); };
  const feed = path.join(__dirname, 'feed'); fs.mkdirSync(feed, { recursive: true });
  fs.copyFileSync(newExe, path.join(feed, 'new.exe')); const buf = fs.readFileSync(newExe), sha = require('crypto').createHash('sha512').update(buf).digest('base64'), nv = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'))).version;
  fs.writeFileSync(path.join(feed, 'latest.yml'), `version: ${nv}\nfiles:\n  - url: new.exe\n    sha512: ${sha}\n    size: ${buf.length}\npath: new.exe\nsha512: ${sha}\nreleaseDate: '2026-12-22T00:00:00.000Z'\n`);
  let got = []; http.createServer((q, r) => { const f = path.join(feed, path.basename(new URL(q.url, 'http://x').pathname)); if (!fs.existsSync(f)) { r.statusCode = 404; return r.end(); } got.push(path.basename(f)); r.setHeader('content-length', fs.statSync(f).size); fs.createReadStream(f).pipe(r); }).listen(8098, '127.0.0.1');
  if (PART === 'stall') {
  console.log('\n1. Control: 0.2.4, Tally behaves'); check((await install(oldExe)) === '0.2.4', 'old installer is 0.2.4');
  reset(); await pair(REAL); check((await run(REAL, 40)).length > 0, '0.2.4 syncs on a normal PC');
  console.log('\n2. 0.2.4, Tally stops partway through its ledger answer'); reset(); await pair(REAL); cut = true;
  check((await run(REAL, 45)).length === 0, '0.2.4 pairs, then never contacts Margyn');
  console.log('\n3. New installer on top, Tally still stopping'); const v = await install(newExe); check(v !== '0.2.4', 'new version in place');
  k = await run(REAL, 60); check(k.some((c) => c.a === 'health' && c.err), 'Margyn hears that the sync failed, and why');
  console.log('\n4. Tally behaves again, nothing re-paired'); cut = false;
  k = await run(REAL, 60); check(k.some((c) => c.a === 'ingest' && c.kind === 'ledgers' && c.rows > 0) && k.some((c) => c.a === 'health'), 'books sent with the same key');
  console.log('\n5. Back to 0.2.4, stuck, then the PC is switched off and on (no update)'); stop();
  await wait(3000); fs.rmSync(root(), { recursive: true, force: true, maxRetries: 20, retryDelay: 500 }); await install(oldExe); reset(); await pair(REAL); cut = true; calls = [];
  launch(); await wait(20000); check(calls.length === 0, 'stuck and silent'); stop(); await wait(1500); cut = false;
  k = await run(REAL, 60); check(k.some((c) => c.kind === 'ledgers' && c.rows > 0), 'after the next normal start it sends the books by itself');
  console.log('\n6. 0.2.4 stuck, new version on the update feed');
  const yml = path.join(root(), 'resources', 'app-update.yml'); fs.writeFileSync(yml, fs.readFileSync(yml, 'utf8').replace(/url: .*/, 'url: http://127.0.0.1:8098/'));
  cut = true; calls = []; launch(); await until(() => got.includes('new.exe'), 100); await wait(25000);
  console.log(`  downloaded: ${got.includes('new.exe')}, running version still ${version()}`); check(version() === '0.2.4', 'a stuck 0.2.4 does NOT install the update while it is stuck');
  stop(); await wait(1500); cut = false; front.close(); front.closeAllConnections(); setCfg({ intervalMinutes: 1 }); calls = []; // PC off; on again with Tally not opened yet
  launch(); check(await until(() => version() === nv, 150), `after the next normal start it updates itself to ${nv}`);
  await wait(8000); await new Promise((r) => front.listen(9000, '127.0.0.1', r)); calls = [];
  check(await until(() => calls.some((c) => c.kind === 'ledgers' && c.rows > 0) && calls.some((c) => c.a === 'health' && c.v === nv), 150), 'then Tally is opened and the books arrive, nobody touched the agent');
  } else if (PART === 'ota') {
  console.log('\n10. Over the air: the live 0.2.11 finds the signed 0.2.12 code file by itself; no installer, nobody touches it');
  const OTA = path.join(__dirname, 'ota'), man = JSON.parse(fs.readFileSync(path.join(OTA, 'code.json'))); let asked = [];
  http.createServer((q, r) => { const f = path.join(OTA, path.basename(new URL(q.url, 'http://x').pathname)); asked.push(path.basename(f)); if (!fs.existsSync(f)) { r.statusCode = 404; return r.end(); } fs.createReadStream(f).pipe(r); }).listen(8097, '127.0.0.1');
  process.env.MARGYN_CODE_FEED = 'http://127.0.0.1:8097/code.json'; process.env.MARGYN_CODE_FIRST_CHECK_S = '8';
  const code = path.join(process.env.APPDATA, 'Margyn', 'code'), st = () => { try { return JSON.parse(fs.readFileSync(path.join(code, 'state.json'))); } catch (e) { return {}; } };
  const vs = () => [...new Set(calls.filter((c) => c.a === 'health').map((c) => c.v))].join(','), h = () => require('crypto').createHash('sha256').update(fs.readFileSync(path.join(root(), 'Margyn Tally Agent.exe'))).digest('hex');
  check((await install(oldExe)) === '0.2.11', 'live 0.2.11 installed'); const h0 = h();
  reset(); forceId = '11111111-1111-4111-8111-111111111111'; await pair(REAL); calls = []; launch(); await wait(30000);
  check(asked.includes('code.json') && !asked.includes(man.file) && vs() === '0.2.11', `another PC looks, sees it is not for it, stays on ${vs()}`); stop(); await wait(1500);
  reset(); forceId = man.installs[0]; await pair(REAL); calls = []; asked = []; launch();
  check(await until(() => asked.includes(man.file), 60), 'the chosen PC downloads the update');
  check(await until(() => calls.some((c) => c.a === 'health' && c.v === man.version), 90), `it restarts itself and reports ${man.version}`);
  check(calls.some((c) => c.kind === 'ledgers' && c.rows > 0), 'books still sent, not re-paired'); await wait(65000);
  check(!st().trying && st().current === man.version, 'after a minute it is marked as working'); check(h() === h0, 'the program file itself never changed'); stop(); await wait(1500);
  delete process.env.MARGYN_CODE_FEED; calls = [];
  spawn(path.join(root(), 'Margyn Tally Agent.exe'), ['--remote-debugging-port=9334'], { env: env(REAL), stdio: 'ignore' });
  check(await until(() => vs() === man.version, 60), 'after switching the PC off and on it is still on the new version');
  const pg = (await (await fetch('http://127.0.0.1:9334/json')).json()).find((x) => x.type === 'page'), ws = new WebSocket(pg.webSocketDebuggerUrl); await new Promise((r) => { ws.onopen = r; });
  const txt = await new Promise((r) => { ws.onmessage = (m) => r(JSON.parse(m.data).result.result.value); ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: "(()=>{const e=document.getElementById('app-version'),b=e.getBoundingClientRect();return e.textContent+' | visible '+(b.height>0&&b.bottom<=innerHeight)})()" } })); });
  check(txt === `Version ${man.version} | visible true`, 'the window shows: ' + txt); ws.close(); stop(); await wait(1500);
  fs.writeFileSync(path.join(code, 'code-0.2.99.asar'), 'broken'); fs.writeFileSync(path.join(code, 'state.json'), JSON.stringify({ current: '0.2.99' })); calls = []; launch();
  check(await until(() => calls.some((c) => c.kind === 'ledgers' && c.rows > 0), 60), 'a broken update falls back to the installed version and keeps syncing'); await wait(3000); console.log('  running after the broken one: ' + vs() + '; marked bad: ' + (st().bad || []).join(',')); stop();
  } else if (PART === 'pairagain') {
  console.log('\n12. Stuck on a disconnected pairing for a company that is not open (0.2.11), then the update arrives');
  const OTA = path.join(__dirname, 'ota'), man = JSON.parse(fs.readFileSync(path.join(OTA, 'code.json')));
  http.createServer((q, r) => { const f = path.join(OTA, path.basename(new URL(q.url, 'http://x').pathname)); if (!fs.existsSync(f)) { r.statusCode = 404; return r.end(); } fs.createReadStream(f).pipe(r); }).listen(8097, '127.0.0.1');
  process.env.MARGYN_CODE_FEED = 'http://127.0.0.1:8097/code.json'; process.env.MARGYN_CODE_FIRST_CHECK_S = '25';
  let ws = null, id = 0; const wait4 = new Map();
  const open = async () => { for (let i = 0; i < 40; i++) { try { const pg = (await (await fetch('http://127.0.0.1:9334/json')).json()).find((x) => x.type === 'page'); ws = new WebSocket(pg.webSocketDebuggerUrl); ws.onmessage = (m) => { const d = JSON.parse(m.data); if (wait4.has(d.id)) wait4.get(d.id)(d.result); }; await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; }); return; } catch (e) { await wait(1000); } } throw new Error('window not reachable'); };
  const cdp = (method, params) => new Promise((r) => { const n = ++id; wait4.set(n, r); ws.send(JSON.stringify({ id: n, method, params })); setTimeout(() => r({}), 15000); });
  const js = async (expression) => { const v = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); return v.result && v.result.value; };
  const shot = async (n) => { const v = await cdp('Page.captureScreenshot', { format: 'png' }); if (v.data) fs.writeFileSync(path.join(__dirname, '..', n + '.png'), Buffer.from(v.data, 'base64')); };
  const seen = "[...document.querySelectorAll('section')].filter(x=>!x.classList.contains('hidden')).map(x=>x.id).join()";
  const fits = "(()=>{const b=[...document.querySelectorAll('section:not(.hidden) button:not(.hidden), #app-version')].map(x=>x.getBoundingClientRect().bottom);return Math.max(...b)<=innerHeight})()";
  check((await install(oldExe)) === '0.2.11', 'live 0.2.11 installed'); reset(); forceId = man.installs[0]; await pair(REAL); const oldKey = JSON.parse(fs.readFileSync(CFG)).installKey; forceId = null;
  setCfg({ company: 'DEMO TRADERS - JB - JAIPUR' }); denied.add(oldKey); calls = [];
  spawn(path.join(root(), 'Margyn Tally Agent.exe'), ['--remote-debugging-port=9334'], { env: env(REAL), stdio: 'ignore' }); await open(); await wait(9000);
  check((await js(seen)) === 'view-paired' && /not open in Tally/.test(await js("document.getElementById('sync-error').textContent")), '0.2.11 is stuck: company not open, no pairing screen (same as the photo)');
  check(await until(() => calls.some((c) => c.v === man.version), 120), `it updates itself to ${man.version}, nobody touched it`); await wait(4000); await open();
  check((await js(seen)) === 'view-pair', 'the pairing screen is now showing'); await wait(1500);
  const opts = await js("[...document.getElementById('pick-company').options].map(o=>o.textContent).join(' | ')"); check(opts === 'Choose the company | Margyn Labs | Other Firm (2024-25-26) | Type the name myself', 'open companies to pick from: ' + opts);
  check(await js(fits), 'everything fits in the window'); await shot('pair');
  await js("document.getElementById('input-code').value='WXYZ2345';const p=document.getElementById('pick-company');p.value='Margyn Labs';p.dispatchEvent(new Event('change'));document.getElementById('btn-connect').click()"); calls = calls.filter((c) => c.key !== oldKey);
  check(await until(() => calls.some((c) => c.kind === 'ledgers' && c.rows > 0 && c.key !== oldKey), 60), 'code typed, company picked, books sent with the new pairing'); await wait(3000);
  check((await js(seen)) === 'view-paired' && (await js("document.getElementById('kv-company').textContent")) === 'Margyn Labs', 'window shows connected to the picked company'); check(await js(fits), 'everything fits there too'); await shot('connected');
  await js("document.getElementById('btn-pair-again').click()"); await wait(1500); check((await js(seen)) === 'view-pair' && !(await js("document.getElementById('btn-cancel-pair').classList.contains('hidden')")), 'Pair again opens the pairing screen'); await shot('pair-again');
  await js("document.getElementById('btn-cancel-pair').click()"); await wait(800); check((await js(seen)) === 'view-paired', 'Back keeps the present connection'); calls = []; await js("document.getElementById('btn-sync-now').click()");
  check(await until(() => calls.some((c) => c.kind === 'ledgers' && c.rows > 0), 40), 'and it still syncs'); stop();
  } else if (PART === 'walkin') {
  console.log('\n9. Locked-out 0.2.4 whose pairings were all disconnected; the person double-clicks the new installer and types a new code');
  check((await install(oldExe)) === '0.2.4', 'genuine 0.2.4 installed');
  reset(); fs.mkdirSync(path.dirname(CFG), { recursive: true }); sh('icacls', [path.dirname(CFG), '/reset']);
  await pair(PC); check(/EPERM/.test(await pair(PC)), '0.2.4 shows the EPERM error'); denied.add('key1'); denied.add('key2');
  launch(PC); await wait(8000); calls = [];
  const inst = spawn(newExe, [], { env: env(PC), stdio: 'ignore' }); inst.on('error', (e) => console.log('installer', e.message)); // no /S: as a double-click
  const seen = new Set(); let up = false; // whatever box Windows or the installer shows, read it and click OK as the person would
  for (let i = 0; i < 30 && !up; i++) { await wait(2000); sh('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'click-ok.ps1')]).stdout.split(/\r?\n/).filter((x) => x.trim()).forEach((x) => { if (!seen.has(x)) { seen.add(x); console.log('  screen: ' + x.slice(0, 260)); } }); try { up = version() === nv; } catch (e) { /* being replaced */ } }
  check(up, `the installer replaces the running 0.2.4 with ${nv}`);
  check(await until(() => sh('tasklist', []).stdout.includes('Margyn Tally Agent'), 60), 'Margyn opens by itself afterwards'); await wait(10000);
  check(calls.length > 0 && !calls.some((c) => c.a === 'ingest' && c.key !== 'key1'), 'it unlocked its file and tried the old, disconnected pairing'); stop(); await wait(1500);
  // Same app, opened so the test can look at its window and use it.
  spawn(path.join(root(), 'Margyn Tally Agent.exe'), ['--remote-debugging-port=9333'], { env: env(PC), stdio: 'ignore' });
  let page = null; for (let i = 0; i < 40 && !page; i++) { await wait(1000); try { page = (await (await fetch('http://127.0.0.1:9333/json')).json()).find((x) => x.type === 'page'); } catch (e) { /* not up yet */ } }
  const ws = new WebSocket(page.webSocketDebuggerUrl); await new Promise((r) => { ws.onopen = r; }); let mid = 0;
  const ask = (expression) => new Promise((r) => { const id = ++mid; const on = (m) => { const d = JSON.parse(m.data); if (d.id === id) { ws.removeEventListener('message', on); r(d.result && d.result.result && d.result.result.value); } }; ws.addEventListener('message', on); ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression } })); });
  const shown = (id) => ask(`!document.getElementById('${id}').classList.contains('hidden')`);
  let ok = false; for (let i = 0; i < 40 && !ok; i++) { await wait(1000); ok = (await shown('view-pair')) && (await shown('pair-reconnect')); }
  check(ok, 'its window asks for a new pairing code'); calls = [];
  await ask("document.getElementById('input-code').value='ABCD2345';document.getElementById('input-company').value='Margyn Labs';document.getElementById('btn-connect').click()");
  check(await until(() => calls.some((c) => c.kind === 'ledgers' && c.rows > 0 && c.key === 'key3'), 60), 'after typing the code and clicking Connect, the books are sent');
  await wait(5000); check((await shown('view-paired')) && !(await shown('pair-error')), 'the window shows it is connected, no red error'); console.log('  window: ' + (await ask("document.getElementById('status-text').textContent+' | '+document.getElementById('kv-company').textContent+' | ledgers '+document.getElementById('kv-ledger-count').textContent"))); ws.close(); stop(); await wait(1500);
  const k9 = await run(PC, 60); check(k9.some((c) => c.kind === 'ledgers' && c.key === 'key3'), 'still connected after closing and reopening');
  } else {
  console.log('\n7. 0.2.4 locked out of its key file (EPERM), new version on the feed, agent simply left running'); stop();
  await wait(3000); await install(oldExe); const y7 = path.join(root(), 'resources', 'app-update.yml'); fs.writeFileSync(y7, fs.readFileSync(y7, 'utf8').replace(/url: .*/, 'url: http://127.0.0.1:8098/'));
  // The real thing: user name = PC name, and 0.2.4's own code sets the lock. On a normal PC the file takes its
  // permissions from its folder; this brand-new test profile stamps them on each file, which hid the lock-out.
  const acl = () => sh('icacls', [CFG]).stdout.replace(CFG, '').split('\n').map((x) => x.trim()).filter((x) => x && !/Success/.test(x)).join(', ');
  reset(); fs.mkdirSync(path.dirname(CFG), { recursive: true }); sh('icacls', [path.dirname(CFG), '/reset']);
  fs.writeFileSync(CFG, '{}'); console.log('  normal file: ' + acl()); check(!/:\((?!I\))/.test(acl()), 'test profile behaves like a normal PC (permissions come from the folder)'); fs.unlinkSync(CFG);
  const first = await pair(PC); console.log('  after 0.2.4 pairs: ' + acl());
  const second = await pair(PC); check(/EPERM: operation not permitted, open/.test(second), 'pairing on 0.2.4 shows the EPERM error');
  calls = []; launch(PC); await wait(30000); check(calls.length === 0, '0.2.4 is silent');
  check(await until(() => version() === nv, 150), `it updates itself to ${nv} while running, no restart`);
  check(await until(() => calls.some((c) => c.kind === 'ledgers' && c.rows > 0), 90), 'the new version repairs the file and sends the books, nobody touched anything');
  console.log('  repaired: ' + acl()); console.log('  key used: ' + [...new Set(calls.map((c) => c.key))].join(', ') + '; ' + first); stop();
  sh('icacls', [CFG, '/inheritance:r', '/grant:r', '*S-1-5-18:F']); check(/key readable: key/.test(await pair(PC)), 'pairing on the new version works even when locked out');
  }
  tally.kill(); stop(); console.log(bad ? `\n${bad} FAILED` : '\nALL PASSED'); process.exit(bad ? 1 : 0);
})();
