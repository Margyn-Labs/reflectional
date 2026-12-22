/** Tally stops partway through an answer: the agent must fail that sync, tell Margyn, and be able to sync again.  node dropped.test.js */
const assert = require('assert'), fs = require('fs'), http = require('http'), os = require('os'), path = require('path');
const { spawn } = require('child_process');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'margyn-drop-'));
Object.assign(process.env, { HOME, APPDATA: HOME, XDG_CONFIG_HOME: HOME, TALLY_HOST: '127.0.0.1', TALLY_PORT: '9611', MARGYN_API_BASE: 'http://127.0.0.1:9612' });
const agent = require('./agent.js'), config = require('./config.js'), tally = require('./tallyClient.js');
let cutOn = null, calls = [];
const front = http.createServer((q, s) => { let b = ''; q.on('data', (d) => (b += d)); q.on('end', () => {
  if (cutOn && cutOn.test(b)) { s.writeHead(200, { 'Content-Length': '900000' }); s.write('<ENVELOPE>'); setTimeout(() => q.socket.destroy(), 100); return; }
  if (/DRIP/.test(b)) { s.write('<ENVELOPE>'); const t = setInterval(() => s.write(' '), 50); s.on('close', () => clearInterval(t)); return; }
  const r = http.request({ port: 9610, method: 'POST' }, (m) => { s.writeHead(m.statusCode, m.headers); m.pipe(s); }); r.on('error', () => q.socket.destroy()); r.end(b); }); });
const cloud = http.createServer((q, s) => { let b = ''; q.on('data', (d) => (b += d)); q.on('end', () => { const j = JSON.parse(b || '{}'); calls.push({ a: new URL(q.url, 'http://x').searchParams.get('action'), kind: j.kind, errors: j.errors });
  s.end(JSON.stringify({ ok: true, upserted: (j.rows || []).length, received: (j.rows || []).length, server_time: new Date().toISOString() })); }); });
const within = (p, ms) => Promise.race([p.then(() => 'ok', (e) => e.message), new Promise((r) => setTimeout(() => r('STUCK'), ms))]);
const mock = spawn(process.execPath, [path.join(__dirname, 'mock-tally.js')], { env: Object.assign({}, process.env, { PORT: '9610', MOCK_BOOK: 'test' }), stdio: ['ignore', 'pipe', 'inherit'] });
mock.stdout.once('data', () => front.listen(9611, () => cloud.listen(9612, async () => {
  const log = console.log; console.log = () => {}; let code = 0;
  try {
    config.save({ installKey: 'k', company: 'Margyn Labs' });
    for (const [name, re] of [['company list', /MargynCompanies/], ['ledgers', /MargynLedgers/], ['vouchers', /MargynVouchers|Day ?Book/]]) {
      config.save({ syncState: {} }); calls = []; cutOn = re;
      const r = await within(agent.runFullSync(config.load()), 15000); await new Promise((x) => setTimeout(x, 200));
      assert.notStrictEqual(r, 'STUCK', `${name}: sync must end`);
      assert(calls.some((c) => c.a === 'health'), `${name}: Margyn must hear about it`);
      cutOn = null; calls = [];
      assert.strictEqual(await within(agent.runFullSync(config.load()), 15000), 'ok', `${name}: next sync works`);
      assert(calls.some((c) => c.kind === 'ledgers'), `${name}: ledgers sent on the next sync`);
      log(`PASS  Tally stops during ${name}: sync ends (${r.slice(0, 40)}), Margyn told, next sync sends the books`);
    }
    const d = await within(tally.postXml({ host: '127.0.0.1', port: 9611, xml: 'DRIP', timeoutMs: 1000, hardLimitMs: 1500 }), 5000);
    assert(/never finished/.test(d), d); log('PASS  an answer that drips forever is given up on');
  } catch (e) { log('FAIL ', e.message); code = 1; }
  mock.kill(); process.exit(code);
})));
