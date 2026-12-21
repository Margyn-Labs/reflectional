/**
 * boot.js — first file the program runs. Picks which code to run:
 *   - the newest code update in %APPDATA%\Margyn\code\ (see code-updates.js), or
 *   - the code built into this install (./main.js).
 * The program file itself never changes, so Windows Smart App Control has nothing new to block.
 */
const path = require('path');
const builtinVersion = require('./package.json').version;

let picked = null;
// Microsoft Store copy: run only the code inside the package unless Store code updates are switched
// on (package.json margyn.storeCodeUpdates). It also keeps a code file left by an earlier
// downloaded install (same %APPDATA% folder) from running inside the Store copy.
const storeNoCode = process.windowsStore === true && !((require('./package.json').margyn || {}).storeCodeUpdates);
try { picked = storeNoCode ? null : require('./code-updates').pickAtStart(builtinVersion); } catch (e) { picked = null; }

if (picked) {
  process.env.MARGYN_CODE_VERSION = picked.version;
  try {
    require(path.join(picked.file, 'main.js'));
  } catch (e) {
    // The update would not even load: never use it again, and start over on the built-in code.
    try { require('./code-updates').markBad(picked.version); } catch (e2) { /* ignore */ }
    const { app } = require('electron');
    app.relaunch();
    app.exit(0);
  }
} else {
  process.env.MARGYN_CODE_VERSION = builtinVersion;
  try {
    require('./main.js');
  } catch (e) {
    // The built-in code itself won't load: almost always an antivirus removed one of our files.
    // Say so in plain words instead of Electron's "JavaScript error in main process" box.
    const { app, dialog } = require('electron');
    const show = () => {
      dialog.showErrorBox('Margyn Tally Agent',
        'Margyn Tally Agent could not start because one of its files is missing or blocked.\n\n' +
        'This is usually the antivirus (for example Quick Heal). Open your antivirus, restore Margyn Tally Agent ' +
        'from its quarantine and allow it, then run the Margyn setup file again.\n\n(' + String(e && e.message || e).slice(0, 160) + ')');
      app.exit(1);
    };
    if (app.isReady()) show(); else app.whenReady().then(show);
  }
}
