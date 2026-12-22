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
const cloud = http.createServer((q, s) => { let b = ''; q.on('data', (d) => (b += d)); q.on('end', () => {
  const a = new URL(q.url, 'http://x').searchParams.get('action'); let j = {}; try { j = JSON.parse(b); } catch (e) { /* none */ }
  const now = new Date().toISOString(); calls.push({ a, kind: j.kind, v: j.agent_version, err: j.errors && j.errors.sync, rows: (j.rows || []).length, key: (q.headers.authorization || '').slice(7) });
  s.setHeader('content-type', 'application/json');
  s.end(JSON.stringify(a === 'pair-complete' ? { install_id: 'i' + (++n), install_key: 'key' + n, company_name: j.companyName } : { ok: true, upserted: (j.rows || []).length, received: (j.rows || []).length, server_time: now, agent: { min_version: '0.2.4' } }));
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
  const tally = spawn(process.execPath, [path.join(__dirname, 'mock-tally.js')], { stdio: 'ignore', env: Object.assign({}, process.env, { MOCK_BOOK: 'demo', PORT: '9500' }) }); await wait(1500); await new Promise((r) => front.listen(9000, '127.0.0.1', r));
  const reset = () => { if (fs.existsSync(CFG)) { sh('icacls', [CFG, '/reset']); fs.unlinkSync(CFG); } };
  console.log(`PC name ${PC}, real user ${REAL}`);
  console.log('\n1. Control: 0.2.4, Tally behaves'); check((await install(oldExe)) === '0.2.4', 'old installer is 0.2.4');
  reset(); await pair(REAL); check((await run(REAL, 40)).length > 0, '0.2.4 syncs on a normal PC');
  console.log('\n2. 0.2.4, Tally stops partway through its ledger answer'); reset(); await pair(REAL); cut = true;
  check((await run(REAL, 45)).length === 0, '0.2.4 pairs, then never contacts Margyn');
  console.log('\n3. New installer on top, Tally still stopping'); const v = await install(newExe); check(v !== '0.2.4', 'new version in place');
  let k = await run(REAL, 60); check(k.some((c) => c.a === 'health' && c.err), 'Margyn hears that the sync failed, and why');
  console.log('\n4. Tally behaves again, nothing re-paired'); cut = false;
  k = await run(REAL, 60); check(k.some((c) => c.a === 'ingest' && c.kind === 'ledgers' && c.rows > 0) && k.some((c) => c.a === 'health'), 'books sent with the same key');
  tally.kill(); stop(); console.log(bad ? `\n${bad} FAILED` : '\nALL PASSED'); process.exit(bad ? 1 : 0);
})();
