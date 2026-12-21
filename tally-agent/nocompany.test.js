/** Run: node tally-agent/nocompany.test.js — Tally open with no company loaded (11 Dec 2026). */
// Tally answers every request with an empty envelope (no company loaded). The agent must stop after
// the company check: no ledger, voucher or bill requests, no upload.
const http = require('http'); const path = require('path');
const A = __dirname;
const seen = []; const cloudHits = [];
const tallySrv = http.createServer((req, res) => { let b = ''; req.on('data', c => b += c); req.on('end', () => { seen.push((b.match(/<ID>([^<]+)<\/ID>|SOURCECOLLECTION>([^<]+)</) || [])[0] || b.slice(0, 60)); res.end('<ENVELOPE></ENVELOPE>'); }); });
const cloudSrv = http.createServer((req, res) => { let b = ''; req.on('data', c => b += c); req.on('end', () => { cloudHits.push(new URL(req.url, 'http://x').searchParams.get('action')); res.end('{"ok":true,"upserted":0,"received":0}'); }); });
tallySrv.listen(9821, () => cloudSrv.listen(9822, async () => {
  const H = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'nc-')); process.env.HOME = H; process.env.APPDATA = H;
  const config = require(path.join(A, 'config.js'));
  config.save({ apiBase: 'http://127.0.0.1:9822', tallyHost: '127.0.0.1', tallyPort: 9821, company: 'Margyn Labs', installKey: 'k' });
  const agent = require(path.join(A, 'agent.js'));
  let err = null; try { await agent.runFullSync(config.load()); } catch (e) { err = e; }
  await new Promise(r => setTimeout(r, 300));
  console.log('error code:', err && err.code, '|', err && err.message.slice(0, 60));
  console.log('tally requests:', seen.length, seen); console.log('cloud calls:', cloudHits);
  const ok = err && err.code === 'no_company' && seen.length === 1 && !cloudHits.includes('ingest');
  console.log(ok ? 'PASS' : 'FAIL'); process.exit(ok ? 0 : 1);
}));
