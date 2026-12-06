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

# Hue describes a colour as a point (x, y) on a colour chart rather than as red,
# green and blue. These two turn a web colour like #ff8800 into that and back.
function ToXY($hex) {
  $c = 1, 3, 5 | ForEach-Object {
    $v = [Convert]::ToInt32($hex.Substring($_, 2), 16) / 255
    if ($v -gt 0.04045) { [math]::Pow(($v + 0.055) / 1.055, 2.4) } else { $v / 12.92 }
  }
  $X = $c[0] * 0.4124 + $c[1] * 0.3576 + $c[2] * 0.1805
  $Y = $c[0] * 0.2126 + $c[1] * 0.7152 + $c[2] * 0.0722
  $Z = $c[0] * 0.0193 + $c[1] * 0.1192 + $c[2] * 0.9505
  $sum = $X + $Y + $Z
  if ($sum -le 0) { return @(0.3227, 0.329) }   # black has no colour, so use white
  @([math]::Round($X / $sum, 4), [math]::Round($Y / $sum, 4))
}
function ToHex($xy) {
  $x = [double]$xy[0]; $y = [double]$xy[1]
  if ($y -le 0) { return "#ffffff" }
  $X = $x / $y; $Z = (1 - $x - $y) / $y
  $c = @(($X * 3.2406 - 1.5372 - $Z * 0.4986), (-$X * 0.9689 + 1.8758 + $Z * 0.0415), ($X * 0.0557 - 0.2040 + $Z * 1.0570))
  $c = $c | ForEach-Object { [math]::Max(0, $_) }
  $top = ($c | Measure-Object -Maximum).Maximum
  if ($top -le 0) { return "#ffffff" }
  $parts = $c | ForEach-Object {
    $v = $_ / $top
    $v = if ($v -le 0.0031308) { 12.92 * $v } else { 1.055 * [math]::Pow($v, 1 / 2.4) - 0.055 }
    "{0:x2}" -f [int][math]::Round([math]::Min(1, [math]::Max(0, $v)) * 255)
  }
  "#" + ($parts -join "")
}
# Shades of white are set by warmth instead. The numbers are Hue's own scale.
$whites = @(
  @{ label = "Warm white"; value = "ct:370"; color = "#ffd9a0" },
  @{ label = "Cool white"; value = "ct:233"; color = "#fff4e5" },
  @{ label = "Daylight"; value = "ct:153"; color = "#e8f1ff" }
)
$shades = @(
  @{ label = "Red"; value = "#ff3b30"; color = "#ff3b30" },
  @{ label = "Orange"; value = "#ff9500"; color = "#ff9500" },
  @{ label = "Green"; value = "#34c759"; color = "#34c759" },
  @{ label = "Blue"; value = "#2f6bff"; color = "#2f6bff" },
  @{ label = "Purple"; value = "#af52de"; color = "#af52de" },
  @{ label = "Pink"; value = "#ff5fa2"; color = "#ff5fa2" }
)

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
try {
  # A ready-made "yes" answer for the certificate question. Quick to build.
  $E = [Linq.Expressions.Expression]
  $inputs = [Linq.Expressions.ParameterExpression[]]@(
    $E::Parameter([object]), $E::Parameter([Security.Cryptography.X509Certificates.X509Certificate]),
    $E::Parameter([Security.Cryptography.X509Certificates.X509Chain]), $E::Parameter([Net.Security.SslPolicyErrors]))
  [Net.ServicePointManager]::ServerCertificateValidationCallback =
    $E::Lambda([Net.Security.RemoteCertificateValidationCallback], $E::Constant($true), $inputs).Compile()
} catch {
  if ($env:WINSTON_STRICT) { throw }
  # The same thing the slower way, for a PC where the quick way is not available.
  Add-Type @"
using System.Net; using System.Security.Cryptography.X509Certificates;
public class HueBridgeTrust : ICertificatePolicy {
  public bool CheckValidationResult(ServicePoint a, X509Certificate b, WebRequest c, int d) { return true; }
}
"@
  [Net.ServicePointManager]::CertificatePolicy = New-Object HueBridgeTrust
}

# Remember which of the two worked, so later runs go straight there.
$schemeFile = Join-Path $PSScriptRoot "scheme.txt"
$api = $null
if (Test-Path $schemeFile) {
  $saved = (Get-Content $schemeFile -Raw).Trim() -split " "
  if ($saved.Count -eq 2 -and $saved[1] -eq $bridge -and $saved[0] -match '^https?$') { $api = "$($saved[0])://$bridge/api" }
}
if (-not $api) {
  $why = ""
  foreach ($scheme in "https", "http") {
    try { Call "${scheme}://$bridge/api/config" | Out-Null; $api = "${scheme}://$bridge/api"; Set-Content $schemeFile "$scheme $bridge"; break } catch { $why = $_.Exception.Message }
  }
  if (-not $api) {
    Remove-Item $bridgeFile -ErrorAction SilentlyContinue
    Finish "Can't reach the bridge" "Tried $bridge and got: $why" "warn" @()
  }
}

# 2. Pair: the bridge hands out a key if its button was pressed in the last 30 seconds.
if ($action -eq "pair") {
  try {
    $reply = @(Call $api "Post" '{"devicetype":"winston#pc"}')[0]
  } catch {
    Remove-Item $schemeFile -ErrorAction SilentlyContinue
    Finish "Pairing failed" "The bridge said: $($_.Exception.Message)" "warn" $pair
  }
  if (-not $reply.success) { Finish "Not paired" "Press the round button on the bridge first, then choose Pair within 30 seconds" "warn" $pair }
  ConvertTo-SecureString $reply.success.username -AsPlainText -Force | ConvertFrom-SecureString | Set-Content $keyFile
}

$key = $null
if (Test-Path $keyFile) {
  try { $key = (New-Object Net.NetworkCredential("", (Get-Content $keyFile | ConvertTo-SecureString))).Password } catch { }
}
if (-not $key) { Finish "Not paired" "Press the round button on the bridge, then choose Pair with bridge" "ok" $pair }

# 3. Do what was asked on the page. Group 0 is every light.
$note = ""
try {
  $change = $null   # a group id and what to send it
  if ($action -eq "all-on") { $change = @("0", @{ on = $true }) }
  if ($action -eq "all-off") { $change = @("0", @{ on = $false }) }
  if ($action -match '^(on|off)-(\d+)$') { $change = @($Matches[2], @{ on = ($Matches[1] -eq "on") }) }
  if ($action -match '^bri-(\d+)$') {
    $id = $Matches[1]
    $pct = 0
    if ([int]::TryParse($env:WINSTON_INPUT_VALUE, [ref]$pct)) {
      $pct = [math]::Min(100, [math]::Max(1, $pct))
      $change = @($id, @{ on = $true; bri = [int][math]::Round($pct * 2.54) })
    }
  }
  if ($action -match '^color-(\d+)$') {
    $id = $Matches[1]
    $pick = "$env:WINSTON_INPUT_VALUE"
    if ($pick -match '^#[0-9a-fA-F]{6}$') { $change = @($id, @{ on = $true; xy = @(ToXY $pick) }) }
    elseif ($pick -match '^ct:(\d{3})$') { $change = @($id, @{ on = $true; ct = [int]$Matches[1] }) }
  }
  if ($change) {
    Call "$api/$key/groups/$($change[0])/action" "Put" ($change[1] | ConvertTo-Json -Compress) | Out-Null
    Start-Sleep -Milliseconds 400   # give the bulbs a moment before reading them back
  }

  if ($action -eq "group-create") {
    $name = "$env:WINSTON_INPUT_NAME".Trim()
    if (-not $name -or $env:WINSTON_INPUT_LIGHTS -notmatch '^\d+(,\d+)*$') {
      $note = "A group needs a name and at least one light"
    } else {
      if ($name.Length -gt 32) { $name = $name.Substring(0, 32) }
      $new = @{ name = $name; lights = @($env:WINSTON_INPUT_LIGHTS -split ","); type = "Zone"; class = "Other" }
      # Zones show up in the Hue app too. Older bridges only know plain light groups.
      $reply = @(Call "$api/$key/groups" "Post" ([Text.Encoding]::UTF8.GetBytes(($new | ConvertTo-Json -Compress))))[0]
      if (-not $reply.success) {
        $new.Remove("class"); $new.type = "LightGroup"
        $reply = @(Call "$api/$key/groups" "Post" ([Text.Encoding]::UTF8.GetBytes(($new | ConvertTo-Json -Compress))))[0]
      }
      if (-not $reply.success) { $note = "The bridge would not make the group: $($reply.error.description)" }
    }
  }
  if ($action -match '^group-delete-(\d+)$') { Call "$api/$key/groups/$($Matches[1])" "Delete" | Out-Null }

  # 4. Read everything.
  $groups = Call "$api/$key/groups"
  $lights = Call "$api/$key/lights"
} catch {
  # Forget where the bridge was, so the next run looks for it afresh.
  Remove-Item $schemeFile, $bridgeFile -ErrorAction SilentlyContinue
  Finish "The bridge stopped answering" "$($_.Exception.Message)" "warn" @()
}
# When the bridge refuses the key it answers with a list holding an error.
if ($groups.error) { Finish "The bridge did not accept the saved key" "Press the round button on the bridge, then choose Pair with bridge" "warn" $pair }

# Rooms come from the Hue app. Groups are your own sets of lights, made here or as Zones in the app.
$rooms = @()
$own = @()
$lit = @()
foreach ($g in $groups.PSObject.Properties) {
  $group = $g.Value
  $isRoom = $group.type -eq "Room"
  if (-not $isRoom -and $group.type -ne "Zone" -and $group.type -ne "LightGroup") { continue }
  $on = [bool]$group.state.any_on
  $count = @($group.lights).Count
  $row = @{
    title  = $group.name
    detail = "$count light$(if ($count -ne 1) { 's' })"
    status = if ($group.state.all_on) { "On" } elseif ($on) { "Some on" } else { "Off" }
    sort   = "$([int](-not $on))$($group.name)"
  }
  $row.actions = @(if ($on) { @{ id = "off-$($g.Name)"; label = "Turn off" } } else { @{ id = "on-$($g.Name)"; label = "Turn on" } })
  if ($null -ne $group.action.bri) {
    $row.slider = @{ id = "bri-$($g.Name)"; label = "Brightness"; value = [int][math]::Max(1, [math]::Round($group.action.bri / 2.54)) }
  }
  # Colour lights get the full choice; lights that only do whites get the whites.
  if ($null -ne $group.action.xy) {
    $now = if ($group.action.colormode -eq "ct") { "#ffd9a0" } else { ToHex $group.action.xy }
    $row.colors = @{ id = "color-$($g.Name)"; label = "Colour"; value = $now; presets = @($whites + $shades) }
  } elseif ($null -ne $group.action.ct) {
    $row.colors = @{ id = "color-$($g.Name)"; label = "Colour"; presets = $whites }
  }
  if ($isRoom) {
    if ($on) { $lit += $group.name }
    $rooms += $row
  } else {
    $row.actions += @{ id = "group-delete-$($g.Name)"; label = "Delete"; confirm = "Delete the group $($group.name)? The lights themselves are not affected." }
    $own += $row
  }
}
$rooms = @($rooms | Sort-Object { $_.sort } | ForEach-Object { $_.Remove("sort"); $_ })
$own = @($own | Sort-Object { $_.sort } | ForEach-Object { $_.Remove("sort"); $_ })

$rows = @()
$choices = @()
$onCount = 0
$lost = 0
foreach ($l in $lights.PSObject.Properties) {
  $light = $l.Value
  $choices += @{ value = $l.Name; label = $light.name }
  $row = @{ title = $light.name; detail = "$($light.productname)"; status = "Off"; sort = "1$($light.name)" }
  if (-not $light.state.reachable) {
    $lost++
    $row.status = "Unreachable"; $row.level = "warn"; $row.sort = "2$($light.name)"
  } elseif ($light.state.on) {
    $onCount++
    $row.sort = "0$($light.name)"
    $row.status = if ($null -ne $light.state.bri) { "On $([int][math]::Round($light.state.bri / 2.54))%" } else { "On" }
  }
  $rows += $row
}
$rows = @($rows | Sort-Object { $_.sort } | ForEach-Object { $_.Remove("sort"); $_ })
$choices = @($choices | Sort-Object { $_.label })

$blocks = @(
  @{ type = "stats"; items = @(
    @{ label = "Lights on"; value = "$onCount" },
    @{ label = "Rooms lit"; value = "$($lit.Count) of $($rooms.Count)" },
    @{ label = "Unreachable"; value = "$lost" },
    @{ label = "Bridge"; value = $bridge }
  ) },
  @{ type = "list"; title = "Rooms"; rows = $rooms }
)
if ($own.Count -gt 0) { $blocks += @{ type = "list"; title = "Groups"; rows = $own } }
$blocks += @{ type = "form"; title = "Make a new group"; action = "group-create"; submit = "Create group"; fields = @(
  @{ key = "NAME"; label = "Name"; type = "text" },
  @{ key = "LIGHTS"; label = "Lights"; type = "checks"; options = $choices }
) }
$blocks += @{ type = "list"; title = "Lights"; rows = $rows }

$detail = if ($lit.Count -gt 0) { "Lit: $($lit -join ', ')" } else { "Everything is off" }
if ($note) { $detail = $note }
@{
  headline = "$onCount of $($rows.Count) lights on"
  detail   = $detail
  level    = $(if ($note) { "warn" } else { "ok" })
  actions  = @(@{ id = "all-on"; label = "All on" }, @{ id = "all-off"; label = "All off" })
  blocks   = $blocks
} | ConvertTo-Json -Depth 8
