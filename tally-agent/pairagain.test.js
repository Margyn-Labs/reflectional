/** Run: node tally-agent/pairagain.test.js — a PC left on a disconnected pairing for a company that isn't open (23 Dec 2026). */
const http = require('http'), fs = require('fs'), os = require('os'), path = require('path');
const H = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-')); process.env.HOME = H; process.env.APPDATA = H; delete process.env.XDG_CONFIG_HOME;
const OPEN = ['Demo Traders - (2020-21-22-23-24-25-26-27)', 'Other Firm (2024-25-26)'];
let dead = new Set(['old']), healthAnswer = null; const hits = []; let bad = 0;
const check = (ok, t) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${t}`); if (!ok) bad++; };
const cloudSrv = http.createServer((q, r) => { let b = ''; q.on('data', (c) => (b += c)); q.on('end', () => {
  const a = new URL(q.url, 'http://x').searchParams.get('action'), key = (q.headers.authorization || '').slice(7); hits.push(a + ':' + key);
  if (a === 'pair-complete') return r.end(JSON.stringify({ install_id: 'i2', install_key: 'new', company_name: JSON.parse(b).companyName }));
  if (dead.has(key)) { r.statusCode = 401; return r.end('{"error":"unauthorized"}'); }
  if (healthAnswer) { r.statusCode = healthAnswer; return r.end('{"error":"server"}'); }
  r.end('{"ok":true}'); }); });
cloudSrv.listen(9832, '127.0.0.1', async () => {
  const tally = require('./tallyClient'), config = require('./config'), agent = require('./agent');
  tally.testConnection = async () => ({ reachable: true }); let asked = 0;
  tally.postXml = async () => { asked++; return 'x'; };
  tally.parseCompanyFacts = () => OPEN.map((name) => ({ name, books_from: '20240401' })); tally.parseInfo = () => ({ product: 'tallyprime', company: OPEN[0] });
  const set = (key) => config.save({ apiBase: 'http://127.0.0.1:9832', company: 'DEMO TRADERS - JB - JAIPUR', installKey: key, installId: 'i1', companyGuid: 'g-old', syncState: { lastAlterId: 900, strategy: 'x', provenRequests: ['company-facts'], blockedRequests: ['bad-one'] } });
  const sync = async () => { hits.length = 0; try { await agent.runFullSync(config.load()); return null; } catch (e) { return e; } };
  set('old'); let e = await sync(); check(e.code === 'company_not_open' && e.keyRejected === true, 'disconnected pairing is noticed even though the company is not open'); check(hits.length === 1, 'Margyn is told once');
  set('good'); e = await sync(); check(e.keyAccepted === true && !e.keyRejected, 'a good pairing with the company closed is not treated as disconnected');
  healthAnswer = 500; e = await sync(); check(!e.keyAccepted && !e.keyRejected, 'a Margyn hiccup is not treated as disconnected'); healthAnswer = null;
  check(JSON.stringify(await agent.listCompanies(config.load())) === JSON.stringify(OPEN), 'open companies are listed for picking');
  const real = tally.parseCompanyFacts; tally.parseCompanyFacts = () => { throw new Error('no'); }; check((await agent.listCompanies(config.load())).length === 0, 'Tally cannot say: empty list, no error'); tally.parseCompanyFacts = real;
  await agent.performPair({ code: 'ABCD2345', company: OPEN[0], cfg: config.load() }); const c = config.load();
  check(c.installKey === 'new' && c.company === OPEN[0] && !c.companyGuid, 'pairing again moves to the picked company');
  check(!c.syncState.lastAlterId && !c.syncState.strategy, "the old company's reading position is forgotten"); check(c.syncState.blockedRequests[0] === 'bad-one', 'requests that upset this Tally stay off');
  console.log(bad ? `${bad} FAILED` : 'ALL PASSED'); process.exit(bad ? 1 : 0);
});
