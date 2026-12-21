/**
 * code-updates.js — updates that Windows Smart App Control cannot block.
 *
 * Why: our installer and program are unsigned. On a PC where Smart App Control is ON, Windows runs
 * only the program files it already knows; every newly built installer or .exe is blocked (Varad's
 * laptop, 10-11 Dec 2026). Windows checks programs, not the files a program reads. So the program
 * (Margyn Tally Agent.exe, Electron 31) stays exactly as installed, and an update is only a new code
 * file: an .asar archive holding main.js, the window, and the Tally engine (tally-agent/).
 *
 * Flow:
 *   1. check(): read <feed>/code.json, a manifest signed with Margyn's Ed25519 key (private key
 *      lives only on the release Mac). Skip unless it is newer than what runs, meant for this PC
 *      (optional `installs` list = staged rollout), and built for this Electron major.
 *   2. Download code-<version>.asar to %APPDATA%\Margyn\code\, check size + sha256, keep it.
 *   3. Restart the same program. boot.js asks pickAtStart() which code to run.
 *   4. Rollback: a version that does not reach markHealthy() (60 s of running) on two starts in a
 *      row is marked bad and never used again; the built-in code runs instead.
 *
 * No Electron APIs here except via the injected options, so tests run in plain Node.
 */
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const http = require('http');
// original-fs treats .asar files as plain files (Electron's fs would try to open them as folders).
let fs;
try { fs = require('original-fs'); } catch (e) { fs = require('fs'); }

const FEED = 'https://pub-432244bb0d9047989ffc94163a2fea75.r2.dev/tally-agent/code.json';
const PUBLIC_KEY = '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEABYHfTyIPYxB1F7NttkQmaCVNdinn6isNaT3AbWFd5d8=\n-----END PUBLIC KEY-----\n';
const MAX_FAILED_STARTS = 2;

let DIR = null;
function setDir(dir) { DIR = dir; }
function dir() {
  if (DIR) return DIR;
  const base = process.env.APPDATA || path.join(require('os').homedir(), '.config');
  return path.join(base, 'Margyn', 'code');
}
const statePath = () => path.join(dir(), 'state.json');

function loadState() {
  try { return JSON.parse(fs.readFileSync(statePath(), 'utf8')); } catch (e) { return {}; }
}
function saveState(s) {
  fs.mkdirSync(dir(), { recursive: true });
  const tmp = statePath() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
  fs.renameSync(tmp, statePath());
}

function cmp(a, b) {
  const pa = String(a || '0').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0) ? -1 : 1;
  }
  return 0;
}

const fileFor = (version) => path.join(dir(), `code-${version}.asar`);

/** Called by boot.js before anything else. Returns { version, file } to run, or null = built-in. */
function pickAtStart(builtinVersion) {
  const s = loadState();
  const v = s.current;
  if (!v || cmp(v, builtinVersion) <= 0) return null;
  if ((s.bad || []).includes(v)) return null;
  const file = fileFor(v);
  if (!fs.existsSync(file)) return null;
  const tries = s.trying && s.trying.version === v ? s.trying.starts : 0;
  if (tries >= MAX_FAILED_STARTS) {
    s.bad = (s.bad || []).concat(v);
    s.current = null;
    s.trying = null;
    s.lastRollback = { version: v, at: new Date().toISOString() };
    saveState(s);
    return null;
  }
  s.trying = { version: v, starts: tries + 1 };
  saveState(s);
  return { version: v, file };
}

/** The running code works (called after 60 s). Clears the failed-start counter. */
function markHealthy(version) {
  const s = loadState();
  if (s.trying && s.trying.version === version) { s.trying = null; saveState(s); }
}

/** A code file that cannot even load: never use it again. */
function markBad(version) {
  const s = loadState();
  s.bad = (s.bad || []).concat(version);
  if (s.current === version) s.current = null;
  s.trying = null;
  s.lastRollback = { version, at: new Date().toISOString() };
  saveState(s);
}

function lastRollback() { return loadState().lastRollback || null; }

function signedText(m) {
  return [m.version, m.file, m.sha256, m.size, m.electron, (m.installs || []).join(',')].join('\n');
}
function verifyManifest(m, publicKey = PUBLIC_KEY) {
  if (!m || !m.version || !m.file || !/^[0-9a-f]{64}$/.test(m.sha256 || '') || !m.sig) return false;
  if (!/^code-[0-9.]+\.asar$/.test(m.file)) return false;
  try {
    return crypto.verify(null, Buffer.from(signedText(m)), publicKey, Buffer.from(m.sig, 'base64'));
  } catch (e) { return false; }
}

function get(url, { asStream = false, hops = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.get(url, { timeout: 60000, headers: { 'Cache-Control': 'no-cache' } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && hops < 3) {
        res.resume();
        return resolve(get(new URL(res.headers.location, url).toString(), { asStream, hops: hops + 1 }));
      }
      if (res.statusCode === 404) { res.resume(); return resolve(null); }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode}`)); }
      if (asStream) return resolve(res);
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; if (body.length > 65536) req.destroy(new Error('manifest too large')); });
      res.on('end', () => resolve(body));
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', reject);
  });
}

function download(url, dest, expectSha, expectSize) {
  return get(url, { asStream: true }).then((res) => new Promise((resolve, reject) => {
    if (!res) return reject(new Error('code file missing on the server'));
    const part = dest + '.part';
    const out = fs.createWriteStream(part);
    const hash = crypto.createHash('sha256');
    let size = 0;
    res.on('data', (c) => { hash.update(c); size += c.length; });
    res.on('error', reject);
    out.on('error', reject);
    out.on('finish', () => {
      const sha = hash.digest('hex');
      if (sha !== expectSha || (expectSize && size !== expectSize)) {
        try { fs.unlinkSync(part); } catch (e) { /* ignore */ }
        return reject(new Error('downloaded code did not match its signature'));
      }
      fs.renameSync(part, dest);
      resolve();
    });
    res.pipe(out);
  }));
}

/** Keep the running version and the newest download; delete older code files. */
function cleanup(keep) {
  try {
    for (const f of fs.readdirSync(dir())) {
      const m = /^code-([0-9.]+)\.asar(\.part)?$/.exec(f);
      if (m && !keep.includes(m[1])) fs.unlinkSync(path.join(dir(), f));
    }
  } catch (e) { /* ignore */ }
}

/**
 * Looks for newer code. Resolves to { version } when a new code file is downloaded and ready
 * (the caller restarts the program), or null when there is nothing to do.
 *   running     version running now (built-in or a code update)
 *   installId   this PC's id, for staged rollouts
 *   electron    process.versions.electron
 */
async function check({ running, installId, electron, feed = FEED, publicKey = PUBLIC_KEY, log = () => {} }) {
  const body = await get(feed);
  if (!body) return null; // no code.json published: nothing to do
  let m;
  try { m = JSON.parse(body); } catch (e) { throw new Error('code.json is not valid JSON'); }
  if (!verifyManifest(m, publicKey)) throw new Error('code.json signature is not Margyn\'s; ignored');
  if (cmp(m.version, running) <= 0) return null;
  if (Array.isArray(m.installs) && m.installs.length && !m.installs.includes(installId)) return null;
  if (m.electron && String(electron || '').split('.')[0] !== String(m.electron)) return null;
  const s = loadState();
  if ((s.bad || []).includes(m.version)) return null;
  const dest = fileFor(m.version);
  fs.mkdirSync(dir(), { recursive: true });
  if (!fs.existsSync(dest)) {
    log(`Downloading Margyn Tally Agent ${m.version} …`);
    await download(new URL(m.file, feed).toString(), dest, m.sha256, m.size);
  }
  const s2 = loadState();
  s2.current = m.version;
  s2.trying = null;
  saveState(s2);
  cleanup([running, m.version]);
  return { version: m.version };
}

module.exports = { FEED, setDir, dir, pickAtStart, markHealthy, markBad, lastRollback, check, verifyManifest, signedText, cmp, loadState };
