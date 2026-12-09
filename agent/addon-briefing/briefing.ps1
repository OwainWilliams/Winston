# Winston add-on: a short briefing written by the Winston agent.
#
# This only launches the agent's briefing program and passes its JSON on. Winston runs
# it every 30 minutes, but the program keeps the last briefing and only asks the AI for
# a new one when the old one is older than REFRESH_HOURS (or when "Refresh now" is
# pressed), so most runs cost nothing.

function Show-Card($headline, $detail) {
  @{ headline = $headline; detail = $detail; level = "warn" } | ConvertTo-Json -Compress
  exit 0
}

$dir = $env:WINSTON_SETTING_AGENT_DIR
if (-not $dir -or -not (Test-Path (Join-Path $dir "src\briefing-main.ts"))) {
  Show-Card "Briefing needs setting up" "In Settings, enter the full path to the agent folder"
}

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { Show-Card "Briefing needs Node.js" "Install Node.js 20 or newer, then try again" }

$tsx = Join-Path $dir "node_modules\tsx\dist\cli.mjs"
if (-not (Test-Path $tsx)) { Show-Card "Briefing needs installing" "Run npm install in the agent folder" }

Set-Location $dir
$out = & $node.Source $tsx "src\briefing-main.ts" 2>$null
if (-not $out) { Show-Card "Briefing unavailable" "The agent printed nothing. Run npm run briefing in the agent folder to see why" }
$out -join "`n"
