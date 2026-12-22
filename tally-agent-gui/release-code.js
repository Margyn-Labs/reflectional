#!/usr/bin/env node
/**
 * release-code.js — makes a code update (see code-updates.js) from the last build.
 *
 *   npx electron-builder --win nsis --x64 --publish never     (builds dist/win-unpacked)
 *   node release-code.js [--installs <id>,<id>] [--out <folder>]
 *
 * Writes <out>/code-<version>.asar and <out>/code.json, signed with the Ed25519 key at
 * ~/.margyn/agent-code-signing-key.pem (never in the repo). Upload code-<version>.asar FIRST,
 * code.json LAST, to R2 margyn-downloads/tally-agent/.
 * --installs limits the update to those tally_installs ids (test on one PC first); leave it out
 * to send it to every agent.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { signedText, verifyManifest } = require('./code-updates');

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const version = require('./package.json').version;
const electron = String(require('./node_modules/electron/package.json').version).split('.')[0];
const src = path.join(__dirname, 'dist', 'win-unpacked', 'resources', 'app.asar');
const out = opt('--out') || path.join(__dirname, `code-release-${version}`);
const keyPath = path.join(os.homedir(), '.margyn', 'agent-code-signing-key.pem');

if (!fs.existsSync(src)) { console.error(`No build at ${src}. Run electron-builder first.`); process.exit(1); }
const engineVersion = require('../tally-agent/package.json').version;
if (engineVersion !== version) { console.error(`Version mismatch: app ${version}, engine ${engineVersion}.`); process.exit(1); }

fs.mkdirSync(out, { recursive: true });
const file = `code-${version}.asar`;
fs.copyFileSync(src, path.join(out, file));
const buf = fs.readFileSync(path.join(out, file));
const m = {
  version,
  file,
  sha256: crypto.createHash('sha256').update(buf).digest('hex'),
  size: buf.length,
  electron,
  installs: (opt('--installs') || '').split(',').map((s) => s.trim()).filter(Boolean),
  released_at: new Date().toISOString()
};
m.sig = crypto.sign(null, Buffer.from(signedText(m)), fs.readFileSync(keyPath)).toString('base64');
if (!verifyManifest(m)) { console.error('Signature check failed: key does not match code-updates.js PUBLIC_KEY.'); process.exit(1); }
fs.writeFileSync(path.join(out, 'code.json'), JSON.stringify(m, null, 2) + '\n');
console.log(`Code update ${version} (${(m.size / 1e6).toFixed(1)} MB) for ${m.installs.length ? m.installs.join(', ') : 'every agent'} -> ${out}`);
