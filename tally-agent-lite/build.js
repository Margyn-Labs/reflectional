/**
 * Build the browser-edition agent for the website:  node tally-agent-lite/build.js
 * Writes agent/version.json, agent/bundle-<version>.json and agent/setup.js at the repo root;
 * Vercel serves them at https://www.margynlabs.com/agent/... Agents check version.json hourly.
 * The version is tally-agent/package.json's. To release: bump it, build, PR, merge.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'agent');
const version = require(path.join(ROOT, 'tally-agent', 'package.json')).version;
const files = {};
const add = (rel, src) => { files[rel] = fs.readFileSync(path.join(ROOT, src)).toString('base64'); };
for (const f of ['service.js', 'ui.html', 'launcher.js']) add(f, path.join('tally-agent-lite', f));
for (const f of ['agent.js', 'cloud.js', 'config.js', 'tallyClient.js', 'voucherSync.js', 'package.json']) add('tally-agent/' + f, path.join('tally-agent', f));

const bundle = Buffer.from(JSON.stringify({ version, built_at: new Date().toISOString(), files }));
const name = `bundle-${version}.json`;
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, name), bundle);
fs.writeFileSync(path.join(OUT, 'version.json'), JSON.stringify({ version, bundle: name, sha512: crypto.createHash('sha512').update(bundle).digest('base64') }, null, 2) + '\n');
fs.copyFileSync(path.join(__dirname, 'setup.js'), path.join(OUT, 'setup.js'));
console.log(`agent/${name} (${Object.keys(files).length} files, ${bundle.length} bytes), version.json, setup.js`);
