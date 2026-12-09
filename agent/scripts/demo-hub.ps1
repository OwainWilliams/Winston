# Runs a Winston hub in DEMO mode (pretend data) for developing the agent.
#
# It must not touch the real Winston. The hub writes its secret to
# %APPDATA%\Winston\hub-token, and a second hub would overwrite the real one's,
# so this points APPDATA at a throwaway folder and uses another port.
#
#   npm run demo-hub                 (leave it running in its own terminal)
#   then, in another terminal:
#   $env:WINSTON_DIR = "$env:TEMP\winston-agent-demo\Winston"
#   $env:WINSTON_HUB_URL = "http://127.0.0.1:7384"
#   npm start
#
# Add-ons that this demo hub launches (such as the briefing) inherit its environment,
# so it also tells them where the demo hub is and where the real Anthropic sign-in lives.

$ErrorActionPreference = "Stop"
$root = Join-Path $env:TEMP "winston-agent-demo"
New-Item -ItemType Directory -Force (Join-Path $root "Winston") | Out-Null

# Work this out BEFORE APPDATA is redirected: the sign-in from `ant auth login` is kept there.
$env:ANTHROPIC_CONFIG_DIR = Join-Path $env:APPDATA "Anthropic"
$env:WINSTON_HUB_URL = "http://127.0.0.1:7384"

$env:APPDATA = $root   # os.UserConfigDir() reads this, so the hub's data lands under $root\Winston
$hub = Join-Path $PSScriptRoot "..\..\hub"

Write-Host "Demo hub data folder: $root\Winston"
Write-Host "Demo hub address:     http://127.0.0.1:7384"
Write-Host "Stop it with Ctrl+C. The real Winston is not touched."
Set-Location $hub
go run . -demo -background -addr 127.0.0.1:7384
