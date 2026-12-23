/**
 * main.js — Electron main process.
 *
 * Owns: tray icon, the small popup window, the background sync-loop timer,
 * and the IPC bridge to the renderer. Contains NO Tally-XML logic, no
 * pairing/cloud-auth logic of its own — all of that is required from
 * ../tally-agent/ via agent-lib.js and called as-is.
 *
 * Never sends the raw install key or pairing code to the renderer or to
 * console — only descriptive status strings.
 */

const path = require('path');
const { app, BrowserWindow, Tray, Menu, ipcMain, nativeImage, screen } = require('electron');
const { agent, config, tally, cloud } = require('./agent-lib');

// Self-update: installed agents fetch newer builds from Margyn's download bucket (see build.publish
// in package.json) and install them silently between syncs, so a fix never needs a visit to the
// client's machine. Optional at runtime: a missing module only disables updating.
let autoUpdater = null;
try { ({ autoUpdater } = require('electron-updater')); } catch (e) { autoUpdater = null; }

// Code updates: only the code file changes, never the program, so Smart App Control can't block
// them (see code-updates.js). This is how every PC gets fixes; the installer route above is kept
// for the rare change to the program itself, and only where Windows allows it.
const codeUpdates = require('./code-updates');

/* Microsoft Store copy (MSIX package, signed by Microsoft). The Store installs and updates it, so:
 *   - no installer updates (Store rule; the installer would also fight the Store's copy),
 *   - no code-file updates unless package.json "margyn.storeCodeUpdates" is true (boot.js skips
 *     them too), because Store policy 10.2.2 limits downloaded code,
 *   - start at login comes from the package's StartupTask, not the Run key (MSIX hides that write).
 * process.windowsStore is set by Electron when it runs from an MSIX/AppX package. */
const IS_STORE = process.windowsStore === true;
const STORE_CODE_UPDATES = IS_STORE && !!((require('./package.json').margyn || {}).storeCodeUpdates);
const CODE_VERSION = process.env.MARGYN_CODE_VERSION || app.getVersion();

/* Windows Smart App Control (Windows 11). When it is ON it blocks unsigned installers, and our agent is
 * unsigned. An update closes the agent first and then runs the installer, so a blocked installer would
 * leave the agent closed, and it would repeat on every restart. Seen on Varad's laptop 10 Dec 2026.
 * We read the setting once at start, skip self-updates while it is ON, and send it with diagnostics
 * (tally_installs.diagnostics.windows) so we can see it per customer before releasing an update. */
const os = require('os');
const { execFile } = require('child_process');
let windowsInfo = null;
function parseSmartAppControl(regOutput) {
  const m = /VerifiedAndReputablePolicyState\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(String(regOutput || ''));
  if (!m) return 'not_found'; // Windows 10, or older Windows 11: no Smart App Control
  const v = parseInt(m[1], 16);
  return v === 1 ? 'on' : v === 2 ? 'evaluation' : v === 0 ? 'off' : 'unknown_' + v;
}
function readWindowsInfo() {
  if (process.platform !== 'win32') return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile('reg', ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\CI\\Policy', '/v', 'VerifiedAndReputablePolicyState'],
      { timeout: 5000, windowsHide: true },
      (err, out) => resolve({ build: os.release(), smart_app_control: parseSmartAppControl(err ? '' : out), store: IS_STORE }));
  });
}
// Diagnostics carry the Windows facts (agent.js builds the rest; same cloud module instance).
const sendHealth = cloud.health;
cloud.health = (base, key, payload) => sendHealth(base, key, windowsInfo ? Object.assign({}, payload, { windows: windowsInfo }) : payload);

let mainWindow = null;
let tray = null;
let syncTimer = null;

/* ------------------------------------------------------------------ */
/* Single instance — double-clicking the app again just focuses the    */
/* window that's already running instead of starting a second copy.    */
/* ------------------------------------------------------------------ */
/* Heartbeat: the running copy writes %APPDATA%\Margyn\agent-alive.json every 20 s. If a second
 * launch can't get the lock AND that file is stale, the first copy is frozen (seen 21 Dec 2026: a
 * stuck copy made every later launch do nothing and blocked reinstalls). Then this launch closes it
 * and starts fresh, once. If even that fails, say so in plain words instead of doing nothing. */
const fs = require('fs');
const ALIVE_FILE = path.join(process.env.APPDATA || path.join(require('os').homedir(), '.config'), 'Margyn', 'agent-alive.json');
const ALIVE_EVERY_MS = 20 * 1000;
const ALIVE_STALE_MS = 2 * 60 * 1000;
function readAlive() {
  try { return JSON.parse(fs.readFileSync(ALIVE_FILE, 'utf8')); } catch (e) { return null; }
}
function writeAlive() {
  try {
    fs.mkdirSync(path.dirname(ALIVE_FILE), { recursive: true });
    fs.writeFileSync(ALIVE_FILE, JSON.stringify({ pid: process.pid, at: Date.now() }));
  } catch (e) { /* non-fatal */ }
}
/* Windows reuses process ids, so only close the pid if it is still this program. */
function pidIsOurs(pid) {
  if (process.platform !== 'win32') return false;
  try {
    const out = require('child_process').execFileSync('tasklist', ['/FI', 'PID eq ' + Number(pid), '/FO', 'CSV', '/NH'],
      { timeout: 5000, windowsHide: true, encoding: 'utf8' });
    return out.toLowerCase().includes(path.basename(process.execPath).toLowerCase());
  } catch (e) { return false; }
}
function aliveIsStale(a, now) {
  return !!(a && a.pid && a.pid !== process.pid && typeof a.at === 'number' && now - a.at > ALIVE_STALE_MS);
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  const alive = readAlive();
  const retried = process.argv.includes('--recovered');
  if (aliveIsStale(alive, Date.now()) && !retried) {
    if (pidIsOurs(alive.pid)) { try { process.kill(alive.pid); } catch (e) { /* not ours to close */ } }
    setTimeout(() => {
      app.relaunch({ args: process.argv.slice(1).concat(['--recovered']) });
      app.exit(0);
    }, 2500);
  } else if (aliveIsStale(alive, Date.now()) && retried) {
    app.whenReady().then(() => {
      require('electron').dialog.showErrorBox('Margyn Tally Agent',
        'An older copy of Margyn Tally Agent is stuck and Windows will not let it close.\n\nPlease restart this computer. Margyn Tally Agent will start by itself after that.');
      app.exit(0);
    });
  } else {
    app.quit(); // normal case: the running copy shows its window (second-instance below)
  }
} else {
  app.on('second-instance', () => {
    // Opening the app again always brings the window back, even if Windows refuses to hand focus
    // to a background process (briefly on top, then normal).
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      if (!mainWindow.isVisible()) toggleWindowNearTray(); else { mainWindow.show(); mainWindow.focus(); }
      mainWindow.setAlwaysOnTop(true);
      setTimeout(() => { try { mainWindow.setAlwaysOnTop(false); } catch (e) { /* ignore */ } }, 1500);
    }
  });
}

/* Paired = has an install key Margyn still accepts. Before that the window behaves like a normal
 * window (stays open, taskbar button); after it, like a tray popup. */
function isPairedNow() {
  try { return !!config.load().installKey && !runtimeState.keyRejected && !runtimeState.pairAgain; } catch (e) { return false; }
}
/* Call whenever pairing state may have changed. */
function refreshWindowMode() {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setSkipTaskbar(isPairedNow());
}

const MAX_LOG_LINES = 200;
const logBuffer = []; // { ts: number, msg: string }

const runtimeState = {
  syncing: false,
  lastSyncAt: null,      // epoch ms
  lastSyncCount: null,   // number of ledgers on the last successful sync
  lastSyncError: null,   // string or null
  // Margyn refused this PC's install key (revoked, or a pairing replaced it). The key is KEPT and
  // still retried every interval: the server also answers 401 when its own database lookup fails,
  // so throwing the key away could disconnect every customer on one bad minute. We only show the
  // pairing screen so the owner can type a fresh code; a later good sync or a new pairing clears it.
  keyRejected: false,
  // The owner clicked "Pair again". The present pairing keeps syncing until a new code is accepted.
  pairAgain: false
};

function addLog(msg) {
  const entry = { ts: Date.now(), msg: String(msg) };
  logBuffer.push(entry);
  if (logBuffer.length > MAX_LOG_LINES) logBuffer.shift();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('margyn:log', entry);
  }
}

function broadcastState() {
  refreshWindowMode();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('margyn:state', getDisplayState());
  }
}

/** Builds the state object sent to the renderer. Never includes installKey. */
function getDisplayState() {
  const cfg = config.load();
  return {
    paired: !!cfg.installKey && !runtimeState.keyRejected && !runtimeState.pairAgain,
    pairAgain: runtimeState.pairAgain && !!cfg.installKey && !runtimeState.keyRejected,
    keyRejected: runtimeState.keyRejected,
    company: cfg.company || '',
    version: CODE_VERSION,
    apiBase: cfg.apiBase,
    tallyHost: cfg.tallyHost,
    tallyPort: cfg.tallyPort,
    intervalMinutes: cfg.intervalMinutes,
    tallyProduct: cfg.tallyProduct,
    tallyVersion: cfg.tallyVersion,
    syncing: runtimeState.syncing,
    lastSyncAt: runtimeState.lastSyncAt,
    lastSyncCount: runtimeState.lastSyncCount,
    lastSyncError: runtimeState.lastSyncError,
    logs: logBuffer.slice(-50)
  };
}

/* ------------------------------------------------------------------ */
/* Sync loop — mirrors agent.js's `run` command (tick now, then every  */
/* intervalMinutes), reusing agent.runLedgerSync() as-is.              */
/* ------------------------------------------------------------------ */
let listing = null; // open-company lookup in progress, for the pairing screen
async function listCompanies() {
  if (listing) return listing;
  for (let i = 0; i < 20 && runtimeState.syncing; i++) await new Promise((r) => setTimeout(r, 500));
  if (runtimeState.syncing) return [];
  if (!listing) listing = agent.listCompanies(config.load()).catch(() => []).finally(() => { listing = null; });
  return listing;
}

async function doSync() {
  if (runtimeState.syncing) return; // don't overlap
  const cfg = config.load();
  if (!cfg.installKey) {
    addLog('Skipped sync — not paired yet.');
    return;
  }
  runtimeState.syncing = true;
  broadcastState();
  if (listing) await listing; // one conversation with Tally at a time
  addLog(`Syncing from Tally at ${cfg.tallyHost}:${cfg.tallyPort} …`);
  try {
    // runFullSync does ledgers (hard) + vouchers + bills (soft-fail, logged
    // via config.load()'s own console — the GUI's log area shows the summary).
    const result = await agent.runFullSync(cfg, { dryRun: false });
    const led = result && result.ledgers;
    const count = (led && (led.received ?? led.upserted)) ?? null;
    runtimeState.lastSyncAt = Date.now();
    runtimeState.lastSyncCount = count;
    runtimeState.lastSyncError = null;
    runtimeState.keyRejected = false;
    const v = result && result.vouchers;
    const vtxt = !v ? 'no vouchers'
      : v.error ? 'vouchers skipped'
      : v.mode === 'unchanged' ? 'vouchers up to date'
      : `${v.received} vouchers`;
    addLog(`Sync complete — ${count == null ? '?' : count} ledgers, ${vtxt}.`);
  } catch (e) {
    runtimeState.lastSyncError = e.message;
    if (e.keyAccepted) runtimeState.keyRejected = false;
    if (e.code === 'unauthorized' || e.keyRejected) {
      runtimeState.keyRejected = true;
      addLog(`Margyn did not accept this computer's key. Type a new pairing code to reconnect.`);
    } else {
      addLog(`Sync failed: ${e.message}`);
    }
  } finally {
    runtimeState.syncing = false;
    broadcastState();
  }
}

function startSyncLoop() {
  if (syncTimer) clearInterval(syncTimer);
  const cfg = config.load();
  if (!cfg.installKey) return; // nothing to loop until paired
  const everyMs = Math.max(1, cfg.intervalMinutes) * 60 * 1000;
  addLog(`Background sync loop started — every ${cfg.intervalMinutes} min.`);
  doSync(); // tick now, same as agent.js `run`
  syncTimer = setInterval(doSync, everyMs);
}

function stopSyncLoop() {
  if (syncTimer) clearInterval(syncTimer);
  syncTimer = null;
}

/* ------------------------------------------------------------------ */
/* Window / tray                                                       */
/* ------------------------------------------------------------------ */
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 380,
    height: 520,
    show: false,
    resizable: false,
    fullscreenable: false,
    maximizable: false,
    minimizable: false,
    frame: false, // small popup, not full app chrome
    skipTaskbar: isPairedNow(), // unpaired: show a taskbar button so the window can always be found again
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  // Hide on click-away ONLY once paired. Before pairing the person must switch to the Margyn
  // website / WhatsApp to get the code; hiding then made the window vanish with no taskbar button,
  // and people thought the app had closed and reinstalled it again and again (21 Dec 2026).
  mainWindow.on('blur', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (!isPairedNow()) return;
    mainWindow.hide();
  });

  // Never actually destroy on close (there's no close button in this minimal
  // chrome anyway) — hide instead, tray keeps the process alive.
  mainWindow.on('close', (e) => {
    if (!app.isQuitting) {
      e.preventDefault();
      mainWindow.hide();
    }
  });
}

function toggleWindowNearTray() {
  if (!mainWindow) return;
  if (mainWindow.isVisible()) {
    mainWindow.hide();
    return;
  }
  const trayBounds = tray.getBounds();
  const windowBounds = mainWindow.getBounds();
  const display = screen.getDisplayNearestPoint({ x: trayBounds.x, y: trayBounds.y });
  let x = Math.round(trayBounds.x + trayBounds.width / 2 - windowBounds.width / 2);
  let y = process.platform === 'darwin'
    ? Math.round(trayBounds.y + trayBounds.height)
    : Math.round(trayBounds.y - windowBounds.height); // Windows taskbar tray is usually bottom-right

  // Clamp inside the display's work area so the window never opens off-screen.
  const wa = display.workArea;
  x = Math.min(Math.max(x, wa.x), wa.x + wa.width - windowBounds.width);
  y = Math.min(Math.max(y, wa.y), wa.y + wa.height - windowBounds.height);

  mainWindow.setPosition(x, y, false);
  mainWindow.show();
  mainWindow.focus();
}

function createTray() {
  const iconPath = path.join(__dirname, 'assets', 'tray-icon.png');
  const image = nativeImage.createFromPath(iconPath);
  tray = new Tray(image);
  tray.setToolTip('Margyn Tally Agent');

  const menu = Menu.buildFromTemplate([
    { label: 'Open Margyn Tally Agent', click: toggleWindowNearTray },
    { label: 'Sync now', click: () => doSync() },
    { type: 'separator' },
    {
      label: 'Quit',
      click: () => {
        app.isQuitting = true;
        app.quit();
      }
    }
  ]);

  // Left-click toggles the window (matches the task's "clicking the tray
  // icon opens a small window" requirement); right-click shows the menu
  // (standard tray convention on Windows, handled automatically by Electron
  // when both `click` and `on('right-click')` aren't both bound to setContextMenu).
  tray.on('click', toggleWindowNearTray);
  tray.on('right-click', () => tray.popUpContextMenu(menu));
}

/* ------------------------------------------------------------------ */
/* IPC — the only surface the renderer touches. Renderer never requires */
/* agent-lib itself (contextIsolation + no nodeIntegration).            */
/* ------------------------------------------------------------------ */
ipcMain.handle('margyn:get-state', () => getDisplayState());

ipcMain.handle('margyn:pair', async (_evt, { code, company }) => {
  const cfg = config.load();
  try {
    const out = await agent.performPair({ code, company, cfg, onLog: addLog });
    runtimeState.keyRejected = false;
    runtimeState.pairAgain = false;
    runtimeState.lastSyncError = null;
    runtimeState.lastSyncAt = null;
    runtimeState.lastSyncCount = null;
    startSyncLoop();
    broadcastState();
    return { ok: true, company: out.company_name || company };
  } catch (e) {
    addLog(`Pairing failed: ${e.message}`);
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('margyn:companies', () => listCompanies());

ipcMain.handle('margyn:pair-again', (_evt, on) => {
  runtimeState.pairAgain = !!on;
  broadcastState();
  return getDisplayState();
});

ipcMain.handle('margyn:sync-now', async () => {
  await doSync();
  return getDisplayState();
});

// Fast (~3s) reachability probe — separate from Sync now's up-to-30s XML
// round-trip, for quick iteration while changing Tally's settings on-site.
ipcMain.handle('margyn:test-connection', async (_evt, override) => {
  const cfg = config.load();
  const host = (override && override.tallyHost) || cfg.tallyHost;
  const port = (override && override.tallyPort) || cfg.tallyPort;
  const result = await tally.testConnection({ host, port, timeoutMs: 3000 });
  if (result.reachable) {
    addLog(`Test connection — port ${port} on ${host} is OPEN. (This confirms something is listening; click Sync now to confirm it's actually Tally and a company is loaded.)`);
  } else {
    addLog(`Test connection — port ${port} on ${host} is CLOSED (${result.code || result.reason}). Enable Tally's HTTP server on this port and load a company, then test again.`);
  }
  return result;
});

ipcMain.handle('margyn:save-settings', (_evt, patch) => {
  const clean = {};
  if (typeof patch.apiBase === 'string' && patch.apiBase.trim()) clean.apiBase = patch.apiBase.trim().replace(/\/+$/, '');
  if (typeof patch.tallyHost === 'string' && patch.tallyHost.trim()) clean.tallyHost = patch.tallyHost.trim();
  if (patch.tallyPort) clean.tallyPort = parseInt(patch.tallyPort, 10);
  if (patch.intervalMinutes) clean.intervalMinutes = parseInt(patch.intervalMinutes, 10);
  config.save(clean);
  addLog('Settings saved.');
  startSyncLoop(); // re-read new interval / restart with new values
  broadcastState();
  return getDisplayState();
});

/* ------------------------------------------------------------------ */
/* App lifecycle                                                       */
/* ------------------------------------------------------------------ */
/* Start automatically when Windows starts — this is a background sync tool,
 * the user shouldn't have to remember to launch it. Skipped in dev (`npm
 * start`) so it doesn't register the dev binary as a login item. */
function configureAutoStart() {
  if (!app.isPackaged) return;
  if (IS_STORE) return; // StartupTask in the package does this; the user can switch it off in Windows Settings > Apps > Startup
  try {
    const cfg = config.load();
    const wanted = cfg.autoStart !== false; // default on
    app.setLoginItemSettings({ openAtLogin: wanted, path: process.execPath, args: ['--hidden'] });
  } catch (e) { /* non-fatal */ }
}

app.whenReady().then(() => {
  if (!gotLock) return; // a second copy only hands over to the running one (see top)
  writeAlive();
  setInterval(writeAlive, ALIVE_EVERY_MS);
  createWindow();
  createTray();
  configureAutoStart();
  if (agent.setLogger) agent.setLogger(addLog); // agent's step-by-step lines land in Recent Activity
  if (cloud.onDirective) cloud.onDirective(onMargynDirective);
  addLog(`Margyn Tally Agent ${CODE_VERSION} started.`);
  const rb = codeUpdates.lastRollback();
  if (rb && Date.now() - Date.parse(rb.at) < 10 * 60 * 1000) addLog(`Update ${rb.version} did not start properly, so the agent went back to the previous version.`);
  setTimeout(() => { try { codeUpdates.markHealthy(CODE_VERSION); } catch (e) { /* ignore */ } }, 60 * 1000);
  setupCodeUpdates();
  readWindowsInfo().then((w) => { windowsInfo = w; }).catch(() => {});
  setupAutoUpdate();

  // On a fresh install (not paired yet) or a normal manual launch, show the
  // window so the user sees the pairing screen. When Windows auto-launches it
  // at login (`--hidden`), stay in the tray silently.
  // A Store StartupTask can't pass --hidden, so in the Store copy treat a start in the first
  // 10 minutes after Windows starts as the login start. (Fast Startup can make uptime long; then
  // the window just shows once, which is harmless.)
  const launchedHidden = process.argv.includes('--hidden') || (IS_STORE && os.uptime() < 600);
  const cfg = config.load();
  if (!launchedHidden || !cfg.installKey) {
    toggleWindowNearTray();
  }

  startSyncLoop(); // no-op if not paired yet
});

function setupAutoUpdate() {
  if (!app.isPackaged || !autoUpdater || IS_STORE) return; // the Store updates its own copy
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('update-downloaded', (info) => {
    if (windowsInfo && windowsInfo.smart_app_control === 'on') {
      autoUpdater.autoInstallOnAppQuit = false;
      addLog(`Update ${info.version} is ready, but Windows Smart App Control would block it, so this version keeps running. Margyn will help you update.`);
      return;
    }
    addLog(`Update ${info.version} downloaded. Installing it now; the agent restarts in a few seconds.`);
    const install = () => {
      if (runtimeState.syncing) { setTimeout(install, 30000); return; } // never cut a sync in half
      app.isQuitting = true;
      autoUpdater.quitAndInstall(true, true); // silent, relaunch after install
    };
    setTimeout(install, 5000);
  });
  autoUpdater.on('error', (e) => addLog(`Update check skipped (${String(e && e.message || e).slice(0, 120)}).`));
  const check = () => autoUpdater.checkForUpdates().catch(() => {});
  setTimeout(check, 60 * 1000);
  setInterval(check, 3600 * 1000);
  updaterReady = true;
}

let codeCheckBusy = false;
async function checkCodeUpdate() {
  if ((!app.isPackaged && !process.env.MARGYN_CODE_FEED) || codeCheckBusy) return;
  if (IS_STORE && !STORE_CODE_UPDATES) return;
  codeCheckBusy = true;
  try {
    const got = await codeUpdates.check({
      running: CODE_VERSION,
      installId: config.load().installId,
      electron: process.versions.electron,
      feed: process.env.MARGYN_CODE_FEED || codeUpdates.FEED, // override is for tests; the signature check still applies
      log: addLog
    });
    if (got) {
      addLog(`Update ${got.version} downloaded. The agent restarts in a few seconds to use it.`);
      const restart = () => {
        if (runtimeState.syncing) { setTimeout(restart, 30000); return; } // never cut a sync in half
        app.isQuitting = true;
        const args = process.argv.slice(1).filter((a) => a !== '--hidden').concat(['--hidden']);
        app.relaunch({ args });
        app.exit(0);
      };
      setTimeout(restart, 5000);
    }
  } catch (e) {
    addLog(`Update check skipped (${String(e && e.message || e).slice(0, 120)}).`);
  } finally {
    codeCheckBusy = false;
  }
}
function setupCodeUpdates() {
  if (!app.isPackaged && !process.env.MARGYN_CODE_FEED) return;
  if (IS_STORE && !STORE_CODE_UPDATES) { addLog('Updates come from the Microsoft Store.'); return; }
  setTimeout(checkCodeUpdate, (parseInt(process.env.MARGYN_CODE_FIRST_CHECK_S, 10) || 90) * 1000);
  setInterval(checkCodeUpdate, 3600 * 1000);
}

/* Margyn steers agents it can't otherwise reach. Every reply from Margyn carries:
 *   min_version  older than this -> check for the update now and install it as soon as it's down
 *   command      one-off instruction for this PC (resync / recalibrate), applied then synced */
let updaterReady = false;
let lastForcedCheck = 0;
function onMargynDirective(d) {
  if (!d) return;
  if (d.min_version && codeUpdates.cmp(CODE_VERSION, d.min_version) < 0 && Date.now() - lastForcedCheck > 30 * 60 * 1000) {
    lastForcedCheck = Date.now();
    addLog(`Margyn needs version ${d.min_version} or newer. Updating now.`);
    checkCodeUpdate();
    if (updaterReady && autoUpdater) autoUpdater.checkForUpdates().catch(() => {});
  }
  if (d.command && agent.applyCommand && agent.applyCommand(d.command)) {
    setTimeout(() => doSync(), 5000);
  }
}

app.on('window-all-closed', () => {
  // Tray app — do not quit when the window closes/hides. Windows and macOS
  // both keep running via the tray; this only matters on macOS by default,
  // but we override the same way everywhere for consistency during dev.
});

app.on('before-quit', () => {
  app.isQuitting = true;
  if (gotLock) { try { fs.unlinkSync(ALIVE_FILE); } catch (e) { /* ignore */ } }
});
