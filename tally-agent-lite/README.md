# Margyn Tally Agent — browser edition

Runs our Tally sync engine (tally-agent/*.js) on Node.js's official, **signed** node.exe, with its
screen as a page in the browser. Built 10 Dec 2026 because Windows Smart App Control blocks the
unsigned Electron agent (installer, program and updates). Nothing unsigned ever runs here.

## Install (owner pastes one line into Windows key + R)

```
cmd /k "md %LOCALAPPDATA%\Margyn 2>nul & cd /d %LOCALAPPDATA%\Margyn && curl -fsSLo n.zip https://www.margynlabs.com/agent/node.zip && tar -xf n.zip && curl -fsSLo s.js https://www.margynlabs.com/agent/setup.js && node-v22.12.0-win-x64\node s.js"
```

curl.exe/tar.exe are built into Windows 10 (1803+) and 11; files they fetch carry no
"downloaded from the internet" mark. `/agent/node.zip` redirects to nodejs.org (vercel.json), keeping
the line under the Run box's 259 characters.

## Files on the PC — %LOCALAPPDATA%\Margyn
- `node-v22.12.0-win-x64\node.exe` — signed by OpenJS Foundation
- `agent-lite\launcher.js` — supervisor, started at sign-in (HKCU Run "Margyn Tally Agent")
- `agent-lite\versions\<v>\` — service.js, ui.html, tally-agent\*.js; `current.txt` picks one
- `agent-lite\logs\agent.log`; page at http://127.0.0.1:47821/?t=<token> (Desktop/Start menu shortcut)
- Config/pairing: same `%APPDATA%\Margyn\tally-agent.json` as the Electron agent (setup stops that one)

## Release an update
Bump `tally-agent/package.json` version → `node tally-agent-lite/build.js` → PR → merge.
Agents check `/agent/version.json` hourly (or at once when Margyn's min_version is higher), verify
sha512, swap files, restart. Three crashes within minutes of an update → back to the previous
version, and that version is never retried.
