/** The agent's settings file exists but this user may not open it: saving must still work.  node lockedfile.test.js */
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), cp = require('child_process');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'margyn-lock-')); Object.assign(process.env, { HOME, APPDATA: HOME, USERNAME: 'Asha', USERDOMAIN: 'SHOP-PC' });
Object.defineProperty(process, 'platform', { value: 'win32' });
let resetWorks = true; const seen = []; cp.execFileSync = (c, a) => { seen.push(a.slice(1).join(' ')); if (a[1] === '/reset') { if (!resetWorks) throw new Error('denied'); fs.chmodSync(a[0], 0o600); } };
const fresh = () => { delete require.cache[require.resolve('./config.js')]; return require('./config.js'); };
let c = fresh(); c.save({ installKey: 'k1' }); assert(seen[0].includes('SHOP-PC\\Asha:F'));
fs.chmodSync(c.CONFIG_PATH, 0); c = fresh(); assert.strictEqual(c.load().installKey, 'k1'); console.log('PASS  locked out: repaired, old key read');
resetWorks = false; fs.chmodSync(c.CONFIG_PATH, 0); c = fresh(); assert.strictEqual(c.load().installKey, null); c.save({ installKey: 'k2' }); assert.strictEqual(c.load().installKey, 'k2'); console.log('PASS  repair refused: a fresh file is written, pairing works');
