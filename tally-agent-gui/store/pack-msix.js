#!/usr/bin/env node
/**
 * store/pack-msix.js — makes the Microsoft Store package (.msix) on a Mac.
 *
 * Why: electron-builder's `appx` target calls Microsoft's makeappx.exe, which on a Mac needs a
 * Parallels Windows VM. The package itself is just a zip with two index files, so we write it here:
 *   1. `npx electron-builder --win dir --x64 --publish never -c.directories.output=dist-store`
 *      (or the failed `--win appx` run, which leaves the same dist-store/win-unpacked/)
 *   2. `node store/pack-msix.js`  ->  dist-store/Margyn-Tally-Agent-<version>-store.msix
 *
 * The package is UNSIGNED on purpose: Partner Center signs Store packages with Microsoft's
 * certificate. Identity values (identityName / publisher / publisherDisplayName) come from
 * package.json build.appx and must be the ones Partner Center shows under
 * Product identity before uploading; the script refuses to make an upload file while they say
 * PLACEHOLDER unless you pass --allow-placeholder (for a local look only).
 *
 * Layout matches makeappx: app\<win-unpacked files>, assets\<logos>, AppxManifest.xml,
 * AppxBlockMap.xml (SHA-256 of every 64 KB block), [Content_Types].xml. Files are stored, not
 * compressed (same as `makeappx pack /nc`), and the zip carries Zip64 end records like makeappx.
 * Nothing here runs or unpacks the Windows program; it only copies bytes into the zip.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const ROOT = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const appx = (pkg.build && pkg.build.appx) || {};
const OUT_DIR = path.join(ROOT, process.argv.find((a) => a.startsWith('--out='))?.slice(6) || 'dist-store');
const UNPACKED = path.join(OUT_DIR, 'win-unpacked');
const ALLOW_PLACEHOLDER = process.argv.includes('--allow-placeholder');
const BLOCK = 65536;

function fail(msg) { console.error('pack-msix: ' + msg); process.exit(1); }

const placeholder = ['identityName', 'publisher', 'publisherDisplayName'].filter((k) => !appx[k] || /PLACEHOLDER|00000000-0000/.test(appx[k]));
if (placeholder.length && !ALLOW_PLACEHOLDER) fail(`package.json build.appx still has placeholder ${placeholder.join(', ')} — paste the Partner Center values first (or --allow-placeholder for a local test).`);
if (!fs.existsSync(path.join(UNPACKED, `${pkg.build.productName}.exe`))) fail(`no ${UNPACKED}/${pkg.build.productName}.exe — run electron-builder --win dir first.`);

/* ---------- manifest: electron-builder's own template, same substitutions ---------- */
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const version = pkg.version.split('.').concat(['0', '0', '0']).slice(0, 3).join('.') + '.0'; // Store: 4th part must be 0
const productName = pkg.build.productName;
const executable = `app\\${productName}.exe`;
const extensionsXml = appx.customExtensionsPath ? fs.readFileSync(path.join(ROOT, appx.customExtensionsPath), 'utf8') : '';
const template = fs.readFileSync(require.resolve('app-builder-lib/templates/appx/appxmanifest.xml', { paths: [ROOT] }), 'utf8');
const values = {
  identityName: appx.identityName,
  arch: 'x64',
  publisher: appx.publisher, // template wraps it in single quotes
  version,
  displayName: esc(appx.displayName || productName),
  publisherDisplayName: esc(appx.publisherDisplayName),
  description: esc(pkg.description),
  logo: 'assets\\StoreLogo.png',
  resourceLanguages: (appx.languages || ['en-US']).map((l) => `<Resource Language="${l}" />`).join('\n'),
  // electron-builder writes 10.0.14316.0 for both; the Store copy targets Windows 10 1809+ / tested on Windows 11.
  minVersion: '10.0.17763.0',
  maxVersionTested: '10.0.22621.0',
  applicationId: appx.applicationId || 'MargynTallyAgent',
  executable,
  backgroundColor: appx.backgroundColor || 'transparent',
  square150x150Logo: 'assets\\Square150x150Logo.png',
  square44x44Logo: 'assets\\Square44x44Logo.png',
  lockScreen: '',
  defaultTile: '',
  splashScreen: '',
  extensions: extensionsXml.trim() ? `<Extensions>\n${extensionsXml}      </Extensions>` : ''
};
const manifest = template.replace(/\${([a-zA-Z0-9]+)}/g, (m, k) => {
  if (!(k in values)) fail(`template macro ${k} has no value`);
  return values[k];
});

/* ---------- file list ---------- */
function walk(dir, base = '') {
  const out = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const rel = base ? `${base}/${name}` : name;
    const st = fs.statSync(full);
    if (st.isDirectory()) out.push(...walk(full, rel));
    else out.push({ full, rel });
  }
  return out;
}
const entries = [];
for (const f of walk(UNPACKED)) entries.push({ name: `app/${f.rel}`, data: () => fs.readFileSync(f.full) });
const assetDir = path.join(ROOT, 'build', 'appx');
for (const n of ['StoreLogo.png', 'Square150x150Logo.png', 'Square44x44Logo.png']) {
  if (!fs.existsSync(path.join(assetDir, n))) fail(`missing logo build/appx/${n}`);
}
for (const n of fs.readdirSync(assetDir).filter((n) => n.endsWith('.png')).sort()) entries.push({ name: `assets/${n}`, data: () => fs.readFileSync(path.join(assetDir, n)) });
entries.push({ name: 'AppxManifest.xml', data: () => Buffer.from(manifest, 'utf8') });

for (const e of entries) {
  if (!/^[A-Za-z0-9._\-~ /]+$/.test(e.name)) fail(`file name needs more escaping than this script does: ${e.name}`);
}
// OPC part names in the zip are percent-encoded (space -> %20); the block map uses the plain name with backslashes.
const zipName = (n) => (n === '[Content_Types].xml' ? n : n.split('/').map((s) => encodeURIComponent(s)).join('/'));

/* ---------- zip writer (stored entries, Zip64 end records) ---------- */
const outFile = path.join(OUT_DIR, `Margyn-Tally-Agent-${pkg.version}-store.msix`);
const fd = fs.openSync(outFile + '.tmp', 'w');
let offset = 0;
const central = [];
function write(buf) { fs.writeSync(fd, buf); offset += buf.length; }
function addFile(name, data) {
  const nameBuf = Buffer.from(zipName(name), 'utf8');
  const crc = zlib.crc32(data) >>> 0;
  const lfh = Buffer.alloc(30);
  lfh.writeUInt32LE(0x04034b50, 0);
  lfh.writeUInt16LE(45, 4);          // version needed (Zip64-aware, as makeappx)
  lfh.writeUInt16LE(0, 6);           // flags
  lfh.writeUInt16LE(0, 8);           // stored
  lfh.writeUInt16LE(0, 10); lfh.writeUInt16LE(0x21, 12); // DOS time/date (1980-01-01)
  lfh.writeUInt32LE(crc, 14);
  lfh.writeUInt32LE(data.length, 18);
  lfh.writeUInt32LE(data.length, 22);
  lfh.writeUInt16LE(nameBuf.length, 26);
  lfh.writeUInt16LE(0, 28);
  const at = offset;
  write(lfh); write(nameBuf); write(data);
  central.push({ nameBuf, crc, size: data.length, at });
  return 30 + nameBuf.length; // LfhSize for the block map
}

let blockMap = '<?xml version="1.0" encoding="UTF-8" standalone="no"?>\n<BlockMap xmlns="http://schemas.microsoft.com/appx/2010/blockmap" HashMethod="http://www.w3.org/2001/04/xmlenc#sha256">';
const exts = new Set();
let total = 0;
for (const e of entries) {
  const data = e.data();
  total += data.length;
  const lfhSize = addFile(e.name, data);
  blockMap += `<File Name="${esc(e.name.replace(/\//g, '\\'))}" Size="${data.length}" LfhSize="${lfhSize}">`;
  for (let i = 0; i < data.length; i += BLOCK) {
    blockMap += `<Block Hash="${crypto.createHash('sha256').update(data.subarray(i, i + BLOCK)).digest('base64')}"/>`;
  }
  blockMap += '</File>';
  const ext = path.extname(e.name).slice(1).toLowerCase();
  if (ext && e.name !== 'AppxManifest.xml') exts.add(ext);
}
blockMap += '</BlockMap>';
addFile('AppxBlockMap.xml', Buffer.from(blockMap, 'utf8'));

const TYPES = { png: 'image/png', xml: 'application/xml', exe: 'application/x-msdownload', dll: 'application/x-msdownload', html: 'text/html', json: 'application/json', txt: 'text/plain' };
let ct = '<?xml version="1.0" encoding="UTF-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">';
for (const x of [...exts].sort()) ct += `<Default Extension="${x}" ContentType="${TYPES[x] || 'application/octet-stream'}"/>`;
ct += '<Override PartName="/AppxManifest.xml" ContentType="application/vnd.ms-appx.manifest+xml"/>';
ct += '<Override PartName="/AppxBlockMap.xml" ContentType="application/vnd.ms-appx.blockmap+xml"/>';
ct += '</Types>';
addFile('[Content_Types].xml', Buffer.from(ct, 'utf8'));

const cdStart = offset;
for (const c of central) {
  const h = Buffer.alloc(46);
  h.writeUInt32LE(0x02014b50, 0);
  h.writeUInt16LE(45, 4); h.writeUInt16LE(45, 6);
  h.writeUInt16LE(0, 8); h.writeUInt16LE(0, 10);
  h.writeUInt16LE(0, 12); h.writeUInt16LE(0x21, 14);
  h.writeUInt32LE(c.crc, 16);
  h.writeUInt32LE(c.size, 20); h.writeUInt32LE(c.size, 24);
  h.writeUInt16LE(c.nameBuf.length, 28);
  h.writeUInt16LE(0, 30); h.writeUInt16LE(0, 32); h.writeUInt16LE(0, 34); h.writeUInt16LE(0, 36);
  h.writeUInt32LE(0, 38);
  h.writeUInt32LE(c.at, 42);
  write(h); write(c.nameBuf);
}
const cdSize = offset - cdStart;
const z64At = offset;
const z64 = Buffer.alloc(56);
z64.writeUInt32LE(0x06064b50, 0);
z64.writeBigUInt64LE(44n, 4);
z64.writeUInt16LE(45, 12); z64.writeUInt16LE(45, 14);
z64.writeUInt32LE(0, 16); z64.writeUInt32LE(0, 20);
z64.writeBigUInt64LE(BigInt(central.length), 24); z64.writeBigUInt64LE(BigInt(central.length), 32);
z64.writeBigUInt64LE(BigInt(cdSize), 40); z64.writeBigUInt64LE(BigInt(cdStart), 48);
write(z64);
const loc = Buffer.alloc(20);
loc.writeUInt32LE(0x07064b50, 0); loc.writeUInt32LE(0, 4); loc.writeBigUInt64LE(BigInt(z64At), 8); loc.writeUInt32LE(1, 16);
write(loc);
const eocd = Buffer.alloc(22);
eocd.writeUInt32LE(0x06054b50, 0);
eocd.writeUInt16LE(0, 4); eocd.writeUInt16LE(0, 6);
eocd.writeUInt16LE(Math.min(central.length, 0xffff), 8); eocd.writeUInt16LE(Math.min(central.length, 0xffff), 10);
eocd.writeUInt32LE(cdSize, 12); eocd.writeUInt32LE(cdStart, 16);
eocd.writeUInt16LE(0, 20);
write(eocd);
fs.closeSync(fd);
if (offset >= 0xffffffff) fail('package passed 4 GB; this writer only does 32-bit entry offsets');
fs.renameSync(outFile + '.tmp', outFile);
fs.writeFileSync(path.join(OUT_DIR, 'AppxManifest.xml'), manifest);
console.log(`pack-msix: ${outFile}\n  ${entries.length} files, ${(total / 1048576).toFixed(1)} MB, version ${version}${placeholder.length ? '\n  WARNING: placeholder identity — local look only, do NOT upload' : ''}`);
