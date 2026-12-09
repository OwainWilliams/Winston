# Installs the briefing add-on into the DEMO hub (never the real Winston), switches it on,
# lets the hub run it, and prints the card Winston would show.
#
#   npm run demo-hub                          (terminal 1, leave running)
#   powershell -File scripts\try-addon.ps1    (terminal 2)
#
# Add -Refresh to also press "Refresh now" and show that it writes a new briefing.

param([switch]$Refresh)
$ErrorActionPreference = "Stop"

$data  = Join-Path $env:TEMP "winston-agent-demo\Winston"
$agent = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$base  = "http://127.0.0.1:7384"

if (-not (Test-Path (Join-Path $data "hub-token"))) { throw "The demo hub isn't running. Start it with: npm run demo-hub" }
$token = (Get-Content (Join-Path $data "hub-token") -Raw).Trim()
$h = @{ Authorization = "Bearer $token" }

function Post($path, $body) {
  Invoke-RestMethod -Method Post -Uri "$base$path" -Headers $h -ContentType "application/json" -Body ($body | ConvertTo-Json -Depth 5) | Out-Null
}
function Card {
  (Invoke-RestMethod -Uri "$base/api/addons" -Headers $h).addons | Where-Object { $_.id -eq "briefing" }
}
function Tokens {
  $f = Join-Path $data "agent\usage.json"
  if (Test-Path $f) { (Get-Content $f -Raw | ConvertFrom-Json).tokens } else { 0 }
}
function Wait-Result($afterRun) {
  $deadline = (Get-Date).AddSeconds(75)
  while ((Get-Date) -lt $deadline) {
    $c = Card
    if ($c -and $c.last_run -gt $afterRun -and $c.result) { return $c }
    Start-Sleep -Milliseconds 700
  }
  throw "No result from the add-on within 75 seconds. Last error: $((Card).error)"
}
function Show($c) {
  "  level:    $($c.result.level)"
  "  headline: $($c.result.headline)"
  "  detail:   $($c.result.detail)"
  foreach ($b in $c.result.blocks) { "  --- $($b.title)"; $b.text -split "`n" | ForEach-Object { "  $_" } }
  if ($c.error) { "  add-on error: $($c.error)" }
}

# Install into the demo hub's own add-ons folder (the real Winston's is untouched).
$dest = Join-Path $data "addons\briefing"
New-Item -ItemType Directory -Force $dest | Out-Null
Copy-Item (Join-Path $agent "addon-briefing\*") $dest -Force
Invoke-RestMethod -Uri "$base/api/addons" -Headers $h | Out-Null   # lets the hub notice it

Post "/api/addons/briefing/settings" @{ values = @{ AGENT_DIR = $agent; REFRESH_HOURS = "6" } }
$before = Tokens
$start = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds() - 1
Post "/api/addons/briefing/enable" @{ enabled = $true }

"First run (no saved briefing, so it asks the AI):"
$c = Wait-Result $start
Show $c
$afterFirst = Tokens
"  tokens used by this run: $($afterFirst - $before)"

"`nSecond run straight away (fresh briefing, so it must NOT call the AI):"
$start = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
Start-Sleep -Seconds 1
Post "/api/addons/briefing/run" @{ action = "" }
$c = Wait-Result $start
Show $c
"  tokens used by this run: $((Tokens) - $afterFirst)"

if ($Refresh) {
  "`nRefresh now:"
  $before = Tokens
  $start = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
  Start-Sleep -Seconds 1
  Post "/api/addons/briefing/run" @{ action = "refresh" }
  $c = Wait-Result $start
  Show $c
  "  tokens used by this run: $((Tokens) - $before)"
}

"`nOn Winston's home screen (/api/summary):"
(Invoke-RestMethod -Uri "$base/api/summary" -Headers $h).modules | Where-Object { $_.id -eq "addon-briefing" } | Format-List headline, detail, level | Out-String
