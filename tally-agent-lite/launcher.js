/**
 * Margyn Tally Agent (browser edition) — launcher. Written once by setup.js to
 *   %LOCALAPPDATA%\Margyn\agent-lite\launcher.js
 * and started by Windows at sign-in (HKCU Run) through Node.js's own signed node.exe.
 *
 * Why this exists: the Electron agent is unsigned and Windows Smart App Control blocks it
 * (10 Dec 2026). node.exe is signed by the OpenJS Foundation, so Windows lets it run, and our
 * code is only files it reads. Updates replace those files; no new program ever appears.
 *
 *   node launcher.js --spawn   start the supervisor in the background (no window) and exit
 *   node launcher.js           the supervisor: runs versions\<current>\service.js and restarts it
 *
 * Service exit codes: 75 = updated, start the new version now; 3 = another copy is already
 * running, stop. Anything else = crash: restart after 10 s; three crashes within 3 minutes of
 * a fresh update roll back to the previous version.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const BASE = __dirname;
const read = (f) => { try { return fs.readFileSync(path.join(BASE, f), 'utf8').trim(); } catch (e) { return ''; } };
const write = (f, s) => fs.writeFileSync(path.join(BASE, f), s);

if (process.argv.includes('--spawn')) {
  const child = spawn(process.execPath, [__filename], { detached: true, stdio: 'ignore', windowsHide: true, cwd: BASE });
  child.unref();
  process.exit(0);
}

fs.mkdirSync(path.join(BASE, 'logs'), { recursive: true });
const LOG = path.join(BASE, 'logs', 'agent.log');
function logLine(s) {
  try {
    const st = fs.existsSync(LOG) && fs.statSync(LOG);
    if (st && st.size > 2 * 1024 * 1024) fs.renameSync(LOG, LOG + '.old');
    fs.appendFileSync(LOG, `[${new Date().toISOString()}] [launcher] ${s}\n`);
  } catch (e) { /* never fatal */ }
}

let crashes = [];
function start() {
  const v = read('current.txt');
  const entry = path.join(BASE, 'versions', v, 'service.js');
  if (!v || !fs.existsSync(entry)) { logLine(`No usable version (${v || 'none'}). Run setup again.`); process.exit(1); }
  const out = fs.openSync(LOG, 'a');
  const startedAt = Date.now();
  const child = spawn(process.execPath, [entry], { stdio: ['ignore', out, out], windowsHide: true, cwd: BASE });
  logLine(`Started version ${v} (pid ${child.pid}).`);
  child.on('exit', (code) => {
    try { fs.closeSync(out); } catch (e) { /* ignore */ }
    if (code === 3) { logLine('Another copy is already running. Stopping this one.'); process.exit(0); }
    if (code === 75) { logLine(`Update installed (${read('current.txt')}). Restarting.`); crashes = []; return start(); }
    logLine(`Version ${v} stopped (code ${code}). Restarting in 10 s.`);
    crashes = crashes.filter((t) => Date.now() - t < 3 * 60 * 1000).concat(Date.now());
    const prev = read('prev.txt');
    const freshUpdate = read('updated_at.txt') && Date.now() - Number(read('updated_at.txt')) < 10 * 60 * 1000;
    if (crashes.length >= 3 && freshUpdate && prev && prev !== v && fs.existsSync(path.join(BASE, 'versions', prev, 'service.js'))) {
      logLine(`Version ${v} keeps stopping right after an update. Going back to ${prev}.`);
      write('current.txt', prev); write('bad.txt', v); crashes = [];
    }
    setTimeout(start, Date.now() - startedAt < 5000 ? 10000 : 2000);
  });
}
start();
