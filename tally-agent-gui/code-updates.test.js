/** Run: node tally-agent-gui/code-updates.test.js — code-only updates (11 Dec 2026). */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const cu = require('./code-updates');

let pass = 0, fail = 0;
const ok = (c, name) => { if (c) { pass++; console.log('  ✓ ' + name); } else { fail++; console.log('  ✗ ' + name); } };

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const PUB = publicKey.export({ type: 'spki', format: 'pem' });
const other = crypto.generateKeyPairSync('ed25519').privateKey;

const files = {}; // served by the fake R2
const server = http.createServer((req, res) => {
  const name = req.url.split('/').pop();
  if (!(name in files)) { res.statusCode = 404; return res.end(); }
  res.end(files[name]);
});

function publish(version, body, extra = {}, key = privateKey) {
  const file = `code-${version}.asar`;
  files[file] = body;
  const m = Object.assign({ version, file, sha256: crypto.createHash('sha256').update(body).digest('hex'), size: body.length, electron: '31', installs: [] }, extra);
  m.sig = crypto.sign(null, Buffer.from(cu.signedText(m)), key).toString('base64');
  if (extra.tamperAfterSign) { files[file] = Buffer.from('evil'); delete m.tamperAfterSign; }
  files['code.json'] = JSON.stringify(m);
  return m;
}

server.listen(0, async () => {
  const feed = `http://127.0.0.1:${server.address().port}/tally-agent/code.json`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-'));
  cu.setDir(dir);
  const check = (o = {}) => cu.check(Object.assign({ running: '0.2.8', installId: 'pc-1', electron: '31.7.7', feed, publicKey: PUB }, o));

  ok(await check() === null, 'no code.json published -> nothing to do');

  publish('0.2.8', Buffer.from('same'));
  ok(await check() === null, 'same version -> nothing to do');

  publish('0.2.9', Buffer.from('new code'), { installs: ['pc-2'] });
  ok(await check() === null, 'staged rollout for another PC -> skipped');

  publish('0.2.9', Buffer.from('new code'), { electron: '32' });
  ok(await check() === null, 'built for another Electron -> skipped');

  publish('0.2.9', Buffer.from('new code'), {}, other);
  let err = null; try { await check(); } catch (e) { err = e; }
  ok(err && /signature/.test(err.message) && !fs.existsSync(path.join(dir, 'code-0.2.9.asar')), 'manifest signed by another key -> refused, nothing downloaded');

  publish('0.2.9', Buffer.from('new code'), { tamperAfterSign: true });
  err = null; try { await check(); } catch (e) { err = e; }
  ok(err && !fs.existsSync(path.join(dir, 'code-0.2.9.asar')) && !fs.existsSync(path.join(dir, 'code-0.2.9.asar.part')), 'file swapped on the server -> refused, nothing kept');
  ok(!cu.loadState().current, 'state untouched after refusals');

  publish('0.2.9', Buffer.from('new code'), { installs: ['pc-1'] });
  const got = await check();
  ok(got && got.version === '0.2.9' && fs.readFileSync(path.join(dir, 'code-0.2.9.asar'), 'utf8') === 'new code', 'staged rollout for this PC -> downloaded and verified');
  ok(cu.loadState().current === '0.2.9', 'marked as the code to run next');

  // Start-up choice and rollback
  ok(cu.pickAtStart('0.3.0') === null, 'built-in code newer than the update -> built-in runs');
  let p = cu.pickAtStart('0.2.8');
  ok(p && p.version === '0.2.9' && p.file.endsWith('code-0.2.9.asar'), 'start 1 -> runs the update');
  cu.markHealthy('0.2.9');
  ok(!cu.loadState().trying, 'healthy -> failed-start counter cleared');
  p = cu.pickAtStart('0.2.8'); p = cu.pickAtStart('0.2.8');
  ok(p && p.version === '0.2.9', 'crash once -> tried again');
  p = cu.pickAtStart('0.2.8');
  ok(p === null && cu.loadState().bad.includes('0.2.9') && cu.lastRollback().version === '0.2.9', 'crash twice -> rolled back to built-in, marked bad');
  ok(await check() === null, 'bad version is never downloaded again');

  publish('0.2.10', Buffer.from('fixed'));
  const g2 = await check({ running: '0.2.8' });
  ok(g2 && g2.version === '0.2.10' && cu.pickAtStart('0.2.8').version === '0.2.10', 'next good version (0.2.10 > 0.2.9) installs after a rollback');
  ok(!fs.existsSync(path.join(dir, 'code-0.2.9.asar')), 'old code files cleaned up');

  console.log(`\n${pass} passed, ${fail} failed`);
  server.close();
  process.exit(fail ? 1 : 0);
});
