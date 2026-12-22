# CI only: runs installer.win.e2e.js as an ordinary (non-admin) Windows user, as on a customer's PC.
param([string]$Old, [string]$New, [string]$Part = 'stall')
$dir = 'C:\agenttest'; New-Item -ItemType Directory $dir -Force | Out-Null
icacls $dir /grant '*S-1-1-0:(OI)(CI)F' | Out-Null
Copy-Item tally-agent $dir -Recurse; Copy-Item $Old "$dir\old.exe"; Copy-Item $New "$dir\new.exe"
$pw = ConvertTo-SecureString ('Aa1!' + [guid]::NewGuid()) -AsPlainText -Force
New-LocalUser plainuser -Password $pw | Out-Null
Add-LocalGroupMember -SID S-1-5-32-545 -Member plainuser -ErrorAction SilentlyContinue
$node = (Get-Command node).Source
@"
`$env:USERNAME = 'plainuser'; `$env:USERPROFILE = [Environment]::GetFolderPath('UserProfile')
`$env:APPDATA = "`$env:USERPROFILE\AppData\Roaming"; `$env:LOCALAPPDATA = "`$env:USERPROFILE\AppData\Local"
New-Item -ItemType Directory `$env:APPDATA, "`$env:LOCALAPPDATA\Programs" -Force | Out-Null
`$env:TEMP = "`$env:LOCALAPPDATA\Temp"; `$env:TMP = `$env:TEMP; New-Item -ItemType Directory `$env:TEMP -Force | Out-Null
"running as `$(whoami); admin: `$(([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole('Administrators')); profile `$env:USERPROFILE"
& '$node' $dir\tally-agent\installer.win.e2e.js $dir\old.exe $dir\new.exe $Part 2>&1
"EXIT `$LASTEXITCODE"
"@ | Set-Content "$dir\run.ps1"
$cred = New-Object pscredential("$env:COMPUTERNAME\plainuser", $pw)
$p = Start-Process cmd.exe -Credential $cred -LoadUserProfile -WorkingDirectory $dir -PassThru -ArgumentList "/c powershell -NoProfile -ExecutionPolicy Bypass -File $dir\run.ps1 > $dir\out.txt 2>&1"
$p | Wait-Process -Timeout 780 -ErrorAction SilentlyContinue
Get-Content "$dir\out.txt"
if (-not (Select-String -Path "$dir\out.txt" -Pattern '^EXIT 0' -Quiet)) { exit 1 }
