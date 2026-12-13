# Installs (or updates) the Agent chat add-on into Winston's add-ons folder.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1
#
# It copies the add-on's files and writes agent-dir.txt beside them, holding the path of the agent
# folder this script came from. The add-on uses that path when its "Full path to the agent folder"
# setting is empty, so there is nothing to type. The setting still wins if it is filled in, which
# is how to point it somewhere else.
#
# agent-dir.txt is written only to the INSTALLED copy, never into the repository, so a personal
# path is not committed.
#
# Run it again after pulling a new version: it overwrites the add-on's files and keeps your
# settings (Winston stores those separately).

param(
  # Where Winston looks for add-ons. Overridable so this can be tested without touching Winston.
  [string]$Target = (Join-Path (Join-Path $env:APPDATA "Winston") "addons\agent-chat")
)

$ErrorActionPreference = "Stop"
$here = $PSScriptRoot
$agentDir = Split-Path $here -Parent

if (-not (Test-Path (Join-Path $agentDir "src\web.ts"))) {
  Write-Error "This does not look like the agent's addon-chat folder (no ..\src\web.ts). Run install.ps1 from agent\addon-chat in the repository."
}

New-Item -ItemType Directory -Force -Path $Target | Out-Null
foreach ($file in "addon.json", "agent.ps1", "README.md") {
  Copy-Item (Join-Path $here $file) -Destination $Target -Force
}
# UTF-8 without a byte-order mark, so a path with accented letters survives Windows PowerShell 5.1.
[IO.File]::WriteAllText((Join-Path $Target "agent-dir.txt"), $agentDir, (New-Object Text.UTF8Encoding($false)))

$version = (Get-Content (Join-Path $here "addon.json") -Raw | ConvertFrom-Json).version
Write-Host "Installed Agent chat $version to $Target"
Write-Host "Agent folder remembered: $agentDir"
Write-Host ""
Write-Host "Next: in Winston, Settings > Add-ons, switch 'Agent chat' on. You do not need to enter a path."
