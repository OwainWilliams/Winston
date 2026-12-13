# Winston add-on: keeps the Winston agent's web chat running and gives you a link to it.
#
# Winston runs add-ons as short, one-shot programs, so the chat cannot live inside one. Instead
# this add-on SUPERVISES the agent's own web server: each run it checks the server is up, starts
# it if it is not (unless auto-start is off), and prints a card with a link. The server is the
# same `src/web.ts` you would start with `npm run web`; nothing about its safety rules changes.
#
# Rules this script keeps:
#   - It only ever stops a process IT started: the pid is recorded in chat.json and checked
#     against the process's command line (node ... src\web.ts) before it is stopped.
#   - If something else already holds the port (for example you ran `npm run web` yourself) it
#     leaves that alone and just shows the link.
#   - Heating changes are OFF unless the "Let it propose heating changes" setting is "on". Even
#     then the agent only proposes; you press Approve on the page.
#   - The server is started with its output sent to files, not to Winston's pipe. Otherwise
#     Winston would wait for the server to finish and stop this add-on after 60 seconds.
#
# Output is plain ASCII so Windows PowerShell 5.1 cannot mangle it.

$ErrorActionPreference = "Stop"
$port = 7375
$url = "http://localhost:$port"

# Buttons for the kill switch, added to every card once we know the state (see below).
$script:switchActions = @()

function Show-Card($headline, $detail, $level = "warn", $blocks = @(), $actions = @()) {
  @{ headline = $headline; detail = $detail; level = $level; blocks = @($blocks); actions = (@($actions) + @($script:switchActions)) } |
    ConvertTo-Json -Compress -Depth 8
  exit 0
}

# Where the agent's code is: the setting if it is filled in, otherwise the path that install.ps1
# remembered in agent-dir.txt next to this script (so most people never type it).
$dir = $env:WINSTON_SETTING_AGENT_DIR
if (-not $dir) {
  $remembered = Join-Path $PSScriptRoot "agent-dir.txt"
  if (Test-Path $remembered) { $dir = (Get-Content $remembered -Raw -Encoding UTF8).Trim() }
}
if (-not $dir -or -not (Test-Path (Join-Path $dir "src\web.ts"))) {
  Show-Card "Agent chat needs setting up" "Run install.ps1 from the agent's addon-chat folder, or in Settings enter the full path to the agent folder (the one with package.json)"
}
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { Show-Card "Agent chat needs Node.js" "Install Node.js 20 or newer, then try again" }
$tsx = Join-Path $dir "node_modules\tsx\dist\cli.mjs"
if (-not (Test-Path $tsx)) { Show-Card "Agent chat needs installing" "Run npm install in the agent folder" }

$allowChanges = ($env:WINSTON_SETTING_ALLOW_CHANGES -eq "on")
$autoStart = ($env:WINSTON_SETTING_AUTO_START -ne "off")
$action = $env:WINSTON_ACTION

$winstonDir = if ($env:WINSTON_DIR) { $env:WINSTON_DIR } else { Join-Path $env:APPDATA "Winston" }
$stateDir = Join-Path $winstonDir "agent"
$recordFile = Join-Path $stateDir "chat.json"
$logFile = Join-Path $stateDir "chat.log"
New-Item -ItemType Directory -Force -Path $stateDir | Out-Null

function Test-Port {
  $client = New-Object System.Net.Sockets.TcpClient
  try {
    $wait = $client.BeginConnect("127.0.0.1", $port, $null, $null)
    return ($wait.AsyncWaitHandle.WaitOne(700) -and $client.Connected)
  } catch { return $false } finally { $client.Close() }
}

function Get-Record {
  if (-not (Test-Path $recordFile)) { return $null }
  try { return Get-Content $recordFile -Raw | ConvertFrom-Json } catch { return $null }
}

# The server this add-on started, or $null. The command line is checked so a pid that has been
# reused by some other program is never touched.
function Get-OurProcess($record) {
  if (-not $record -or -not $record.pid) { return $null }
  $p = Get-CimInstance Win32_Process -Filter "ProcessId=$([int]$record.pid)" -ErrorAction SilentlyContinue
  if ($p -and $p.CommandLine -like "*src\web.ts*") { return $p }
  return $null
}

function Stop-Agent {
  $p = Get-OurProcess (Get-Record)
  if ($p) {
    # /T also ends the node processes started under the wrapper, so nothing is left holding the port.
    & taskkill.exe /PID $p.ProcessId /T /F 2>&1 | Out-Null
    for ($i = 0; $i -lt 20 -and (Test-Port); $i++) { Start-Sleep -Milliseconds 250 }
  }
  Remove-Item $recordFile -ErrorAction SilentlyContinue
}

# Returns $null on success, or a short reason it did not start.
#
# The server is created through WMI (Win32_Process.Create), NOT Start-Process. Start-Process lets
# the new program inherit this script's output pipe, which is Winston's pipe; Winston would then
# wait for the server to end and kill this add-on at 60 seconds. A WMI-created process inherits
# nothing. It does not inherit the environment either, so what the agent needs is set explicitly
# inside the command. Output goes to chat.log.
function Start-Agent {
  if (Test-Port) { return "Port $port is already in use by another program." }
  $sets = @()
  foreach ($name in @("APPDATA", "LOCALAPPDATA", "USERPROFILE", "WINSTON_DIR", "WINSTON_HUB_URL")) {
    $value = [Environment]::GetEnvironmentVariable($name)
    if ($value) { $sets += "set `"$name=$value`"&&" }
  }
  if ($allowChanges) { $sets += "set `"WINSTON_AGENT_WRITES=on`"&&" }
  $inner = "cd /d `"$dir`"&& " + ($sets -join " ") + " `"$($node.Source)`" `"$tsx`" src\web.ts > `"$logFile`" 2>&1"
  $startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }
  $made = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
    CommandLine = "cmd.exe /d /s /c `"$inner`""
    CurrentDirectory = $dir
    ProcessStartupInformation = $startup
  }
  if ($made.ReturnValue -ne 0 -or -not $made.ProcessId) { return "Windows would not start it (code $($made.ReturnValue))." }
  @{ pid = [int]$made.ProcessId; writes = $allowChanges } | ConvertTo-Json -Compress | Set-Content $recordFile -Encoding ascii
  for ($i = 0; $i -lt 40; $i++) {
    if (Test-Port) { return $null }
    if (-not (Get-Process -Id $made.ProcessId -ErrorAction SilentlyContinue)) { break }
    Start-Sleep -Milliseconds 500
  }
  $why = ""
  if (Test-Path $logFile) { $why = ((Get-Content $logFile -Tail 3) -join " ").Trim() }
  if ($why.Length -gt 200) { $why = $why.Substring(0, 200) }
  & taskkill.exe /PID $made.ProcessId /T /F 2>&1 | Out-Null
  Remove-Item $recordFile -ErrorAction SilentlyContinue
  if ($why) { return "It stopped straight away: $why" }
  return "It did not start listening in time. See chat.log in the agent data folder."
}

# The kill switch: while this file exists the agent cannot propose or approve any heating change.
# The agent checks it on every call, so Pause and Resume take effect at once, with no restart.
# Resume lives here (and in deleting the file by hand) on purpose: the chat page can only pause.
$pauseFile = Join-Path $stateDir "writes-paused"
$changesFile = Join-Path $stateDir "changes.json"

$startError = $null

switch ($action) {
  "pause"   { Set-Content -Path $pauseFile -Value ("paused " + (Get-Date -Format "o")) -Encoding ascii }
  "resume"  { Remove-Item $pauseFile -ErrorAction SilentlyContinue }
  "stop"    { Stop-Agent }
  "start"   { if (-not (Test-Port)) { $startError = Start-Agent } }
  "restart" { Stop-Agent; $startError = Start-Agent }
  default {
    $record = Get-Record
    $ours = Get-OurProcess $record
    if ($ours -and (Test-Port) -and ([bool]$record.writes -ne $allowChanges)) {
      # The setting changed since the server started, so start it again with the new setting.
      Stop-Agent
      $startError = Start-Agent
    } elseif (-not (Test-Port) -and $autoStart) {
      Remove-Item $recordFile -ErrorAction SilentlyContinue
      $startError = Start-Agent
    }
  }
}

$up = Test-Port
$record = Get-Record
$ours = Get-OurProcess $record

$paused = Test-Path $pauseFile
if ($paused) {
  $script:switchActions = @(@{ id = "resume"; label = "Resume heating changes"; confirm = "Let the agent propose and make heating changes again? You still approve each one." })
} elseif ($allowChanges) {
  $script:switchActions = @(@{ id = "pause"; label = "Pause heating changes" })
}

if ($startError) {
  Show-Card "Agent chat did not start" $startError "bad" @() @(@{ id = "restart"; label = "Try again" })
}

if (-not $up) {
  Show-Card "Agent chat is stopped" "Press Start, or switch auto-start on in Settings" "warn" @() @(@{ id = "start"; label = "Start agent chat" })
}

# Running. Say what it can do, and show today's usage if the agent has recorded any.
$mode = if ($ours) {
  if ([bool]$record.writes) { "Can propose heating changes: you approve each one on the page" } else { "Read-only: it can look but not change anything" }
} else {
  "Started outside Winston, so this add-on will not stop or restart it"
}

$today = Get-Date -Format "yyyy-MM-dd"
$stats = @()
$usageFile = Join-Path $stateDir "usage.json"
if (Test-Path $usageFile) {
  try { $u = Get-Content $usageFile -Raw | ConvertFrom-Json; if ($u.date -eq $today) { $stats += @{ label = "Tokens used today"; value = ("{0:N0}" -f [int64]$u.tokens) } } } catch {}
}
$writesFile = Join-Path $stateDir "writes.json"
if (Test-Path $writesFile) {
  try { $w = Get-Content $writesFile -Raw | ConvertFrom-Json; if ($w.date -eq $today) { $stats += @{ label = "Heating changes approved today"; value = [string]$w.count } } } catch {}
}

$blocks = @(@{ type = "list"; title = "Open"; rows = @(@{ title = "Winston agent chat"; detail = $url; status = "Open"; level = "ok"; url = $url }) })
if ($stats.Count -gt 0) { $blocks += @{ type = "stats"; title = "Today"; items = $stats } }

# The latest heating changes the agent attempted (newest first), so a change nobody expected shows here.
if (Test-Path $changesFile) {
  try {
    $rows = @()
    # Windows PowerShell 5.1 returns a JSON array as ONE object, so loop over it, not through the pipeline.
    $all = Get-Content $changesFile -Raw | ConvertFrom-Json
    $shown = 0
    foreach ($c in $all) {
      if ($shown++ -ge 5) { break }
      $when = ([datetime]$c.time).ToString("ddd dd MMM HH:mm")
      $chip = switch ($c.status) { "done" { "Made" } "unconfirmed" { "Not yet confirmed" } default { "Failed" } }
      $lvl = switch ($c.status) { "done" { "ok" } "unconfirmed" { "warn" } default { "bad" } }
      $rows += @{ title = [string]$c.summary; detail = $when; status = $chip; level = $lvl }
    }
    if ($rows.Count -gt 0) { $blocks += @{ type = "list"; title = "Recent heating changes"; rows = $rows } }
  } catch {}
}

$actions = @()
if ($ours) {
  $actions += @{ id = "restart"; label = "Restart" }
  if (-not $autoStart) { $actions += @{ id = "stop"; label = "Stop"; confirm = "Stop the agent chat?" } }
}

if ($paused) {
  Show-Card "Agent chat is running (heating changes PAUSED)" "Nothing can be proposed or approved until you press Resume. $mode" "warn" $blocks $actions
}
Show-Card "Agent chat is running" $mode "ok" $blocks $actions
