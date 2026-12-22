// Windows only: the shipped 0.2.4 installer, then the new installer on top, against a fake Tally and a fake Margyn.
// Usage: node installer.win.e2e.js <old.exe> <new.exe>
const { spawn, spawnSync } = require('child_process');
const fs = require('fs'), http = require('http'), path = require('path');
const [oldExe, newExe] = process.argv.slice(2).map((p) => path.resolve(p));
const PC = process.env.COMPUTERNAME, REAL = process.env.USERNAME;
const CFG = path.join(process.env.APPDATA, 'Margyn', 'tally-agent.json');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let calls = [], n = 0, bad = 0;
const cloud = http.createServer((q, s) => { let b = ''; q.on('data', (d) => (b += d)); q.on('end', () => {
  const a = new URL(q.url, 'http://x').searchParams.get('action'); let j = {}; try { j = JSON.parse(b); } catch (e) { /* none */ }
  const now = new Date().toISOString(); calls.push({ a, kind: j.kind, v: j.agent_version, rows: (j.rows || []).length, key: (q.headers.authorization || '').slice(7) });
  s.setHeader('content-type', 'application/json');
  s.end(JSON.stringify(a === 'pair-complete' ? { install_id: 'i' + (++n), install_key: 'key' + n, company_name: j.companyName } : { ok: true, upserted: (j.rows || []).length, received: (j.rows || []).length, server_time: now, agent: { min_version: '0.2.4' } }));
}); });
const env = (user) => Object.assign({}, process.env, { USERNAME: user, USERDOMAIN: PC, MARGYN_API_BASE: 'http://127.0.0.1:8099' });
const sh = (c, a, e) => spawnSync(c, a, { env: e || process.env, encoding: 'utf8' });
const stop = () => { sh('taskkill', ['/F', '/T', '/IM', 'Margyn Tally Agent.exe']); };
const root = () => { const p = path.join(process.env.LOCALAPPDATA, 'Programs'); const d = fs.readdirSync(p).find((x) => fs.existsSync(path.join(p, x, 'Margyn Tally Agent.exe'))); return path.join(p, d); };
async function install(exe) { stop(); const r = sh(exe, ['/S']); await wait(3000); stop(); await wait(1500); const v = JSON.parse(fs.readFileSync(path.join(root(), 'resources', 'tally-agent', 'package.json'))).version; console.log(`installed ${path.basename(exe)} exit ${r.status} -> agent ${v}`); return v; }
// Pair with the installed agent's own code (what its Pair button runs). Async, so the fake Margyn in this process can answer.
const pair = (user) => new Promise((done) => {
  const p = spawn(process.execPath, ['-e', `const a=require(process.argv[1]+'/agent.js'),c=require(process.argv[1]+'/config.js');a.performPair({code:'ABCD2345',company:'Margyn Labs',cfg:c.load(),onLog(){}}).then(()=>console.log('RESULT paired; key readable: '+(c.load().installKey||'NO')),e=>console.log('RESULT pairing error: '+e.message.slice(0,90)))`, path.join(root(), 'resources', 'tally-agent')], { env: env(user) });
  let o = ''; p.stdout.on('data', (d) => (o += d)); p.stderr.on('data', (d) => (o += d)); p.on('close', () => { const l = (o.match(/RESULT.*/) || [o.slice(-300)])[0]; console.log('  ' + l); done(l); });
});
async function run(user, secs) { calls = []; const p = spawn(path.join(root(), 'Margyn Tally Agent.exe'), ['--hidden'], { env: env(user), stdio: 'ignore' }); p.on('error', (e) => console.log('launch', e.message));
  const end = Date.now() + secs * 1000; while (Date.now() < end && !calls.some((c) => c.a === 'health')) await wait(500);
  stop(); await wait(1500); const k = calls.filter((c) => c.a !== 'pair-complete');
  console.log('  calls after launch: ' + (k.length ? `${k.length}; ` + [...new Set(k.map((c) => `${c.a}${c.kind ? ':' + c.kind : ''} key=${c.key}${c.v ? ' v' + c.v : ''}`))].join(', ') : 'NONE')); return k; }
const check = (ok, t) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${t}`); if (!ok) bad++; };
(async () => {
  await new Promise((r) => cloud.listen(8099, '127.0.0.1', r));
  const tally = spawn(process.execPath, [path.join(__dirname, 'mock-tally.js')], { stdio: 'ignore', env: Object.assign({}, process.env, { MOCK_BOOK: 'demo' }) }); await wait(1500);
  const reset = () => { if (fs.existsSync(CFG)) { sh('icacls', [CFG, '/reset']); fs.unlinkSync(CFG); } };
  console.log(`PC name ${PC}, real user ${REAL}`);
  console.log('\n1. Control: 0.2.4, user name differs from PC name'); check((await install(oldExe)) === '0.2.4', 'old installer is 0.2.4');
  reset(); await pair(REAL); check((await run(REAL, 40)).length > 0, '0.2.4 syncs on a normal PC');
  console.log('\n2. 0.2.4, user name same as PC name'); reset(); await pair(PC); console.log(sh('icacls', [CFG]).stdout.split('\n')[0]);
  check((await run(PC, 40)).length === 0, '0.2.4 pairs, then never contacts Margyn'); await pair(PC);
  console.log('\n3. New installer on top, nothing else done'); const v = await install(newExe); check(v !== '0.2.4', 'new version in place');
  let k = await run(PC, 60); check(k.some((c) => c.a === 'ingest' && c.rows > 0) && k.some((c) => c.a === 'health'), 'reads its old key and sends books, without pairing again');
  console.log('\n4. Pair again on the new version, then restart'); const r = await pair(PC); check(/key readable: key/.test(r), 'pairing keeps a readable key');
  k = await run(PC, 60); check(k.some((c) => c.a === 'ingest'), 'syncs after a restart'); console.log(sh('icacls', [CFG]).stdout.split('\n').slice(0, 4).join('\n'));
  console.log('\n5. New version on a normal PC'); reset(); await pair(REAL); k = await run(REAL, 60); check(k.some((c) => c.a === 'ingest'), 'syncs'); 
  const acl = sh('icacls', [CFG]).stdout; console.log(acl.split('\n').slice(0, 3).join('\n')); check(!/Users:|Everyone:/i.test(acl), 'key file still private to the user');
  tally.kill(); stop(); console.log(bad ? `\n${bad} FAILED` : '\nALL PASSED'); process.exit(bad ? 1 : 0);
})();
