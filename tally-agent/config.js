/**
 * config.js — where the agent keeps its install key and settings.
 *
 * Location (first that applies):
 *   Windows : %APPDATA%\Margyn\tally-agent.json
 *   macOS   : ~/Library/Application Support/Margyn/tally-agent.json
 *   Linux   : $XDG_CONFIG_HOME/margyn/tally-agent.json  or  ~/.config/margyn/tally-agent.json
 *
 * The install key is a real credential. On write we best-effort lock the file
 * down to the current user (chmod 600 on POSIX; icacls on Windows). This is a
 * prototype — a production build would use the OS credential store (Windows
 * Credential Manager / DPAPI).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

function configDir() {
  if (process.platform === 'win32') {
    const base = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(base, 'Margyn');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Margyn');
  }
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'margyn');
}

const CONFIG_PATH = path.join(configDir(), 'tally-agent.json');

function currentFinancialYear() {
  const now = new Date();
  const y = now.getFullYear();
  // Indian FY starts 1 April.
  const startYear = now.getMonth() >= 3 ? y : y - 1;
  return {
    from: `${startYear}0401`,
    to: `${startYear + 1}0331`
  };
}

const icacls = (...args) => execFileSync('icacls', [CONFIG_PATH, ...args], { stdio: 'ignore', windowsHide: true });
const denied = (e) => !!e && (e.code === 'EPERM' || e.code === 'EACCES');

/* Agents up to 0.2.10 could lock themselves out of this file ("EPERM: operation not permitted, open
 * ...tally-agent.json"): the lock named the bare Windows user, which on some PCs is not the person running the
 * agent. Pairing reached Margyn but the key could never be saved or read. These two repair it unaided. */
let resetTriedAt = 0;
function resetAccess() {
  if (process.platform !== 'win32' || Date.now() - resetTriedAt < 60000) return false;
  resetTriedAt = Date.now();
  try { icacls('/reset'); return true; } catch (e) { return false; }
}
function readConfig() {
  try { return fs.readFileSync(CONFIG_PATH, 'utf8'); } catch (e) {
    if (!denied(e) || !resetAccess()) throw e;
    return fs.readFileSync(CONFIG_PATH, 'utf8');
  }
}
function writeConfig(text) {
  const write = () => fs.writeFileSync(CONFIG_PATH, text, { mode: 0o600 });
  try { return write(); } catch (e) { if (!denied(e)) throw e; }
  if (resetAccess()) { try { return write(); } catch (e) { if (!denied(e)) throw e; } }
  fs.rmSync(CONFIG_PATH, { force: true }); // the folder is ours even when the file is not: start a fresh file
  write();
}

/** Keep the file to this user. Best effort, and never at the cost of the agent's own access. */
function lockDown() {
  try {
    if (process.platform !== 'win32') { fs.chmodSync(CONFIG_PATH, 0o600); return; }
    const pc = process.env.USERDOMAIN;
    icacls('/inheritance:r', '/grant:r', `${pc ? pc + '\\' : ''}${process.env.USERNAME}:F`);
    fs.closeSync(fs.openSync(CONFIG_PATH, 'r+'));
  } catch (e) { if (process.platform === 'win32') { try { icacls('/reset'); } catch (e2) { /* ignore */ } } }
}

function load() {
  let file = {};
  try {
    file = JSON.parse(readConfig());
  } catch (e) {
    file = {};
  }

  const fy = currentFinancialYear();

  return {
    path: CONFIG_PATH,
    apiBase: (process.env.MARGYN_API_BASE || file.apiBase || 'https://www.margynlabs.com').replace(/\/+$/, ''),
    tallyHost: process.env.TALLY_HOST || file.tallyHost || '127.0.0.1',
    tallyPort: parseInt(process.env.TALLY_PORT || file.tallyPort || '9000', 10),
    company: process.env.TALLY_COMPANY || file.company || '',
    fromDate: process.env.TALLY_FROM_DATE || file.fromDate || fy.from,
    // True only when someone pinned a start date; otherwise the agent reads the period from Tally itself.
    fromDateExplicit: !!(process.env.TALLY_FROM_DATE || file.fromDate),
    toDate: process.env.TALLY_TO_DATE || file.toDate || fy.to,
    intervalMinutes: parseInt(process.env.SYNC_INTERVAL_MINUTES || file.intervalMinutes || '15', 10),
    installId: file.installId || null,
    installKey: file.installKey || null,
    companyGuid: file.companyGuid || null,
    tallyProduct: file.tallyProduct || null,
    tallyVersion: file.tallyVersion || null,
    // The separate GSTIN request has never been answered by a real Tally (0.2.6). Off unless switched on
    // for a test on our own Tally: "readGstin": true in the config file, or TALLY_READ_GSTIN=1.
    readGstin: process.env.TALLY_READ_GSTIN === '1' || file.readGstin === true,
    // Voucher sync memory: which request shape this Tally answers, AlterID high-water mark, backfill progress.
    syncState: file.syncState && typeof file.syncState === 'object' ? file.syncState : {}
  };
}

function save(patch) {
  const dir = configDir();
  fs.mkdirSync(dir, { recursive: true });

  let existing = {};
  try { existing = JSON.parse(readConfig()); } catch (e) { /* new file */ }

  const next = { ...existing, ...patch };
  writeConfig(JSON.stringify(next, null, 2));

  lockDown();

  return next;
}

module.exports = { load, save, CONFIG_PATH, currentFinancialYear };
