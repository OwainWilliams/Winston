# Philips Hue: shows which lights are on and switches rooms on and off.
# Talks only to the Hue bridge on your own network. The bridge's key is kept
# in key.txt next to this script, encrypted for your Windows account.
$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
$keyFile = Join-Path $PSScriptRoot "key.txt"
$bridgeFile = Join-Path $PSScriptRoot "bridge.txt"
$action = $env:WINSTON_ACTION
$pair = @(@{ id = "pair"; label = "Pair with bridge" })

# Prints a result with no page content and stops.
function Finish($headline, $detail, $level, $actions) {
  @{ headline = $headline; detail = $detail; level = $level; actions = @($actions) } | ConvertTo-Json -Depth 6
  exit
}

# Calls the bridge and reads its reply as UTF-8, so names with accents survive.
function Call($url, $method = "Get", $body = $null) {
  $r = Invoke-WebRequest $url -Method $method -Body $body -TimeoutSec 10 -UseBasicParsing
  [Text.Encoding]::UTF8.GetString($r.RawContentStream.ToArray()) | ConvertFrom-Json
}

# 1. Find the bridge: the setting, then the one found last time, then Hue's lookup service.
$bridge = $env:WINSTON_SETTING_BRIDGE
if (-not $bridge -and (Test-Path $bridgeFile)) { $bridge = (Get-Content $bridgeFile -Raw).Trim() }
if (-not $bridge) {
  try {
    $found = @(Invoke-RestMethod "https://discovery.meethue.com" -TimeoutSec 10)
    if ($found.Count -gt 0) { $bridge = $found[0].internalipaddress; Set-Content $bridgeFile $bridge }
  } catch { }
}
if (-not $bridge) { Finish "No bridge found" "Type your bridge's IP address in Settings" "warn" @() }

# Newer bridges only answer over HTTPS, with a certificate Windows does not know,
# so accept the bridge's certificate. Older ones may only answer over plain HTTP.
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
Add-Type @"
using System.Net; using System.Security.Cryptography.X509Certificates;
public class HueBridgeTrust : ICertificatePolicy {
  public bool CheckValidationResult(ServicePoint a, X509Certificate b, WebRequest c, int d) { return true; }
}
"@
[Net.ServicePointManager]::CertificatePolicy = New-Object HueBridgeTrust

$api = $null
$why = ""
foreach ($scheme in "https", "http") {
  try { Call "${scheme}://$bridge/api/config" | Out-Null; $api = "${scheme}://$bridge/api"; break } catch { $why = $_.Exception.Message }
}
if (-not $api) {
  Remove-Item $bridgeFile -ErrorAction SilentlyContinue
  Finish "Can't reach the bridge" "Tried $bridge and got: $why" "warn" @()
}

# 2. Pair: the bridge hands out a key if its button was pressed in the last 30 seconds.
if ($action -eq "pair") {
  try {
    $reply = @(Call $api "Post" '{"devicetype":"winston#pc"}')[0]
  } catch { Finish "Pairing failed" "The bridge said: $($_.Exception.Message)" "warn" $pair }
  if (-not $reply.success) { Finish "Not paired" "Press the round button on the bridge first, then choose Pair within 30 seconds" "warn" $pair }
  ConvertTo-SecureString $reply.success.username -AsPlainText -Force | ConvertFrom-SecureString | Set-Content $keyFile
}

$key = $null
if (Test-Path $keyFile) {
  try { $key = (New-Object Net.NetworkCredential("", (Get-Content $keyFile | ConvertTo-SecureString))).Password } catch { }
}
if (-not $key) { Finish "Not paired" "Press the round button on the bridge, then choose Pair with bridge" "ok" $pair }

# 3. Switch lights if a button was clicked. Group 0 is every light.
$switch = $null
if ($action -eq "all-on") { $switch = @("0", $true) }
if ($action -eq "all-off") { $switch = @("0", $false) }
if ($action -match '^(on|off)-(\d+)$') { $switch = @($Matches[2], ($Matches[1] -eq "on")) }

try {
  if ($switch) {
    $body = @{ on = $switch[1] } | ConvertTo-Json -Compress
    Call "$api/$key/groups/$($switch[0])/action" "Put" $body | Out-Null
    Start-Sleep -Milliseconds 700   # give the bulbs a moment before reading them back
  }
  # 4. Read everything.
  $groups = Call "$api/$key/groups"
  $lights = Call "$api/$key/lights"
} catch {
  Finish "The bridge stopped answering" "$($_.Exception.Message)" "warn" @()
}
# When the bridge refuses the key it answers with a list holding an error.
if ($groups.error) { Finish "The bridge did not accept the saved key" "Press the round button on the bridge, then choose Pair with bridge" "warn" $pair }

$rooms = @()
$lit = @()
foreach ($g in $groups.PSObject.Properties) {
  $room = $g.Value
  if ($room.type -ne "Room" -and $room.type -ne "Zone") { continue }
  $on = [bool]$room.state.any_on
  $status = if ($room.state.all_on) { "On" } elseif ($on) { "Some on" } else { "Off" }
  if ($on) { $lit += $room.name }
  $count = @($room.lights).Count
  $do = if ($on) { @{ id = "off-$($g.Name)"; label = "Turn off" } } else { @{ id = "on-$($g.Name)"; label = "Turn on" } }
  $rooms += @{ title = $room.name; detail = "$($room.type), $count light$(if ($count -ne 1) { 's' })"; status = $status; action = $do; sort = "$([int](-not $on))$($room.name)" }
}
$rooms = @($rooms | Sort-Object { $_.sort } | ForEach-Object { $_.Remove("sort"); $_ })

$rows = @()
$onCount = 0
$lost = 0
foreach ($l in $lights.PSObject.Properties) {
  $light = $l.Value
  $row = @{ title = $light.name; detail = "$($light.productname)"; status = "Off"; sort = "1$($light.name)" }
  if (-not $light.state.reachable) {
    $lost++
    $row.status = "Unreachable"; $row.level = "warn"; $row.sort = "2$($light.name)"
  } elseif ($light.state.on) {
    $onCount++
    $row.sort = "0$($light.name)"
    $row.status = if ($null -ne $light.state.bri) { "On $([int][math]::Round($light.state.bri / 254 * 100))%" } else { "On" }
  }
  $rows += $row
}
$rows = @($rows | Sort-Object { $_.sort } | ForEach-Object { $_.Remove("sort"); $_ })

$detail = if ($lit.Count -gt 0) { "Lit: $($lit -join ', ')" } else { "Everything is off" }
@{
  headline = "$onCount of $($rows.Count) lights on"
  detail   = $detail
  level    = "ok"
  actions  = @(@{ id = "all-on"; label = "All on" }, @{ id = "all-off"; label = "All off" })
  blocks   = @(
    @{ type = "stats"; items = @(
      @{ label = "Lights on"; value = "$onCount" },
      @{ label = "Rooms lit"; value = "$($lit.Count) of $($rooms.Count)" },
      @{ label = "Unreachable"; value = "$lost" },
      @{ label = "Bridge"; value = $bridge }
    ) },
    @{ type = "list"; title = "Rooms"; rows = $rooms },
    @{ type = "list"; title = "Lights"; rows = $rows }
  )
} | ConvertTo-Json -Depth 6
