# Shows what is playing on Spotify as a record on a turntable, with previous, play/pause and next.
# Signs in with Spotify's PKCE flow, so no client secret is needed. The sign-in is kept
# encrypted for your Windows account (token.bin, next to this script).
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$redirect = "http://127.0.0.1:7373/addons/spotify"   # a real Winston page, so the address Spotify sends you back to shows the code
$scopes   = "user-read-playback-state user-modify-playback-state playlist-read-private playlist-read-collaborative"
$tokenFile   = Join-Path $PSScriptRoot "token.bin"
$pendingFile = Join-Path $PSScriptRoot "pending.json"
$client = "$env:WINSTON_SETTING_CLIENT_ID".Trim()
$action = "$env:WINSTON_ACTION"

function Say($headline, $detail, $level, $blocks) {
  $out = @{ headline = $headline; detail = $detail; level = $level }
  if ($blocks) { $out.blocks = @($blocks) }
  $out | ConvertTo-Json -Depth 8
  exit
}

# Secrets are encrypted with Windows data protection: only this Windows user can read them.
function Protect($text, $file) { ConvertTo-SecureString $text -AsPlainText -Force | ConvertFrom-SecureString | Set-Content $file }
function Unprotect($file) {
  $s = (Get-Content $file -Raw).Trim() | ConvertTo-SecureString
  (New-Object Net.NetworkCredential("", $s)).Password
}

function Json($response) { [Text.Encoding]::UTF8.GetString($response.RawContentStream.ToArray()) | ConvertFrom-Json }

# Spotify's token endpoint. Returns the reply, or throws with Spotify's own wording.
function Token($form) {
  try { Invoke-RestMethod -Method Post -Uri "https://accounts.spotify.com/api/token" -Body $form -TimeoutSec 20 }
  catch {
    $why = $null
    try { $why = ($_.ErrorDetails.Message | ConvertFrom-Json) } catch { }
    if ($why -and $why.error -eq "invalid_grant" -and $form.grant_type -eq "refresh_token") { throw "REVOKED" }
    if ($why.error_description) { throw $why.error_description }
    throw "Spotify did not accept the request ($($_.Exception.Message))"
  }
}

# Calls the Spotify Web API. Returns @{ code; body }.
function Api($method, $path, $access, $body = "{}") {
  $req = @{ Uri = "https://api.spotify.com/v1$path"; Method = $method; UseBasicParsing = $true; TimeoutSec = 20; Headers = @{ Authorization = "Bearer $access" } }
  if ($method -ne "Get") { $req.Body = $body; $req.ContentType = "application/json" }
  try {
    $r = Invoke-WebRequest @req
    @{ code = [int]$r.StatusCode; body = if ($r.RawContentStream.Length) { Json $r } else { $null } }
  } catch {
    if ($_.Exception.Response) { @{ code = [int]$_.Exception.Response.StatusCode; body = $null } }
    else { throw "Could not reach Spotify" }
  }
}

# The "Your playlists" list: one row per playlist with a Play button, and a chip on the one playing now.
# Returns @{ block; reconnect } where reconnect means Spotify has not been given the playlist permission yet.
function Playlists($access, $nowUri) {
  $r = Api "Get" "/me/playlists?limit=50" $access
  if ($r.code -eq 401 -or $r.code -eq 403) {
    return @{ reconnect = $true; block = @{ type = "text"; title = "Your playlists"; text = "Winston needs Spotify's permission to see your playlists. Choose Reconnect (top right), then approve again. Your Client ID is kept." } }
  }
  if ($r.code -ge 300 -or -not $r.body) {
    return @{ block = @{ type = "text"; title = "Your playlists"; text = "Could not load your playlists (Spotify returned HTTP $($r.code))." } }
  }
  $rows = @(foreach ($pl in @($r.body.items)) {
    if (-not $pl -or "$($pl.id)" -notmatch '^[A-Za-z0-9]+$') { continue }
    $count = if ($pl.tracks -and $null -ne $pl.tracks.total) { $pl.tracks.total } elseif ($pl.items -and $null -ne $pl.items.total) { $pl.items.total } else { $null }
    $by = if ($pl.owner.display_name) { "by $($pl.owner.display_name)" } else { $null }
    $row = @{ title = "$($pl.name)"; detail = (@($(if ($null -ne $count) { "$count tracks" }), $by) | Where-Object { $_ }) -join " · "; actions = @(@{ id = "playlist-$($pl.id)"; label = "Play" }) }
    if ($nowUri -and $nowUri -eq $pl.uri) { $row.status = "Playing"; $row.level = "ok" }
    $row
  })
  if (-not $rows.Count) { return @{ block = @{ type = "text"; title = "Your playlists"; text = "You have no playlists yet." } } }
  @{ block = @{ type = "list"; title = "Your playlists"; rows = $rows } }
}

if (-not $client) {
  Say "Not set up" "Add your Spotify Client ID in Settings" "warn" @(
    @{ type = "text"; text = "1. Open developer.spotify.com/dashboard and create an app. 2. Add $redirect as a redirect URI, tick Web API and save. 3. Copy the app's Client ID into this add-on's setting on the Settings page. No client secret is needed." })
}

if ($action -in "disconnect", "reconnect") {
  Remove-Item $tokenFile, $pendingFile -ErrorAction SilentlyContinue
  $action = ""
}

# ---- Not signed in yet: show the link, then take back the address Spotify sends you to ----
if (-not (Test-Path $tokenFile)) {
  $note = $null
  if ($action -eq "connect" -and (Test-Path $pendingFile)) {
    try {
      $pending = Get-Content $pendingFile -Raw | ConvertFrom-Json
      $pasted = "$env:WINSTON_INPUT_ADDRESS".Trim()
      $code  = [regex]::Match($pasted, '[?&]code=([^&#\s]+)').Groups[1].Value
      $state = [regex]::Match($pasted, '[?&]state=([^&#\s]+)').Groups[1].Value
      if ($pasted -match '[?&]error=([^&#\s]+)') { throw "Spotify said: $($Matches[1])" }
      if (-not $code) { throw "That address has no code in it. Paste the whole address from the browser's address bar." }
      if ($state -ne $pending.state) { throw "That address belongs to a different sign-in. Use the link below, then paste the new address." }
      $t = Token @{ grant_type = "authorization_code"; code = [uri]::UnescapeDataString($code); redirect_uri = $redirect; client_id = $client; code_verifier = $pending.verifier }
      Protect $t.refresh_token $tokenFile
      Remove-Item $pendingFile -ErrorAction SilentlyContinue
      $action = ""
    } catch { $note = $_.Exception.Message }
  }
  if (-not (Test-Path $tokenFile)) {
    # Keep the same link for ten minutes so the one you opened still matches.
    $fresh = $false
    if (Test-Path $pendingFile) { $pending = Get-Content $pendingFile -Raw | ConvertFrom-Json; $fresh = ($pending.client -eq $client) -and (((Get-Date).ToUniversalTime() - [datetime]$pending.made).TotalMinutes -lt 10) }
    if (-not $fresh) {
      $bytes = New-Object byte[] 48; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
      $verifier = [Convert]::ToBase64String($bytes).TrimEnd("=").Replace("+", "-").Replace("/", "_")
      $hash = [Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::ASCII.GetBytes($verifier))
      $challenge = [Convert]::ToBase64String($hash).TrimEnd("=").Replace("+", "-").Replace("/", "_")
      $state = [guid]::NewGuid().ToString("N")
      $link = "https://accounts.spotify.com/authorize?response_type=code&code_challenge_method=S256" +
        "&client_id=$([uri]::EscapeDataString($client))&redirect_uri=$([uri]::EscapeDataString($redirect))" +
        "&scope=$([uri]::EscapeDataString($scopes))&state=$state&code_challenge=$challenge"
      $pending = [pscustomobject]@{ client = $client; verifier = $verifier; state = $state; link = $link; made = (Get-Date).ToUniversalTime().ToString("o") }
      $pending | ConvertTo-Json | Set-Content $pendingFile -Encoding UTF8
    }
    Say "Not connected" $(if ($note) { $note } else { "Approve Winston on Spotify to connect" }) "warn" @(
      @{ type = "list"; title = "Step 1"; rows = @(@{ title = "Open Spotify and approve Winston"; detail = "Spotify then sends you back to a Winston page. Copy that page's whole address from the address bar."; url = $pending.link }) },
      @{ type = "form"; title = "Step 2: finish connecting"; action = "connect"; submit = "Connect"; fields = @(@{ key = "ADDRESS"; label = "Address you were sent back to"; type = "text"; maxlength = 2000 }) })
  }
}

# ---- Signed in ----
try {
  try { $t = Token @{ grant_type = "refresh_token"; refresh_token = (Unprotect $tokenFile); client_id = $client } }
  catch {
    if ("$_" -eq "REVOKED") { Remove-Item $tokenFile -ErrorAction SilentlyContinue; Say "Not connected" "Spotify no longer accepts the saved sign-in. Run this add-on again to reconnect." "warn" }
    throw
  }
  if ($t.refresh_token) { Protect $t.refresh_token $tokenFile }   # Spotify sometimes hands out a new one
  $access = $t.access_token

  $note = $null
  $control = @{ play = @("Put", "/me/player/play"); pause = @("Put", "/me/player/pause"); next = @("Post", "/me/player/next"); previous = @("Post", "/me/player/previous") }
  $r = $null
  if ($action -match '^playlist-([A-Za-z0-9]+)$') {
    # Start a playlist. With no active device, use the first one Spotify lists.
    $body = @{ context_uri = "spotify:playlist:$($Matches[1])" } | ConvertTo-Json -Compress
    $r = Api "Put" "/me/player/play" $access $body
    if ($r.code -eq 404) {
      $dev = Api "Get" "/me/player/devices" $access
      $first = @($dev.body.devices) | Where-Object { $_ -and $_.id } | Select-Object -First 1
      if ($first) { $r = Api "Put" "/me/player/play?device_id=$([uri]::EscapeDataString($first.id))" $access $body }
    }
  } elseif ($control.ContainsKey($action)) {
    $r = Api $control[$action][0] $control[$action][1] $access
  }
  if ($r) {
    switch ($r.code) {
      403 { $note = "Spotify only allows playback control on Premium accounts."; break }
      404 { $note = "No Spotify device is available. Open Spotify on a phone or PC first."; break }
      { $_ -ge 300 } { $note = "Spotify said no (HTTP $_)."; break }
      default { Start-Sleep -Milliseconds 800 }   # let Spotify catch up before reading it back
    }
  }

  $r = Api "Get" "/me/player" $access
  if ($r.code -eq 429) { Say "Spotify asked Winston to slow down" "Trying again in a minute" "warn" }
  if ($r.code -ge 300) { Say "Can't read Spotify" "Spotify returned HTTP $($r.code)" "warn" }
  $p = $r.body
  $nowUri = if ($p -and $p.context) { "$($p.context.uri)" } else { $null }
  $lists = Playlists $access $nowUri
  $disconnect = @(@{ id = "disconnect"; label = "Disconnect"; confirm = "Disconnect Winston from Spotify?" })
  if ($lists.reconnect) { $disconnect = @(@{ id = "reconnect"; label = "Reconnect" }) }

  if (-not $p -or -not $p.item) {
    $out = @{ headline = "Nothing playing"; detail = $(if ($note) { $note } else { "Pick a playlist below, or start music on any Spotify device" }); level = $(if ($note) { "warn" } else { "ok" }); actions = $disconnect
      blocks = @(@{ type = "record"; state = "Idle"; title = "Nothing playing"; artist = "Pick a playlist below to start."; active = $false; playing = $false
        actions = @(@{ id = "previous"; label = "Previous track"; glyph = "previous" }, @{ id = "play"; label = "Play"; glyph = "play" }, @{ id = "next"; label = "Next track"; glyph = "next" }) }, $lists.block) }
    $out | ConvertTo-Json -Depth 9
    exit
  }

  $artists = ($p.item.artists | ForEach-Object { $_.name }) -join ", "
  $art = if ($p.item.album.images.Count) { $p.item.album.images[0].url } else { $null }
  $playing = [bool]$p.is_playing
  $toggle = if ($playing) { @{ id = "pause"; label = "Pause"; glyph = "pause" } } else { @{ id = "play"; label = "Play"; glyph = "play" } }
  @{
    headline = $(if ($playing) { $p.item.name } else { "$($p.item.name) (paused)" })
    detail   = $(if ($note) { $note } else { $artists })
    level    = $(if ($note) { "warn" } else { "ok" })
    actions  = $disconnect
    blocks   = @(@{
      type = "record"; state = $(if ($playing) { "Now playing on $($p.device.name)" } else { "Paused on $($p.device.name)" })
      title = $p.item.name; artist = $artists; album = $p.item.album.name; art = $art
      active = $true; playing = $playing; progress_ms = [int]$p.progress_ms; duration_ms = [int]$p.item.duration_ms
      actions = @(@{ id = "previous"; label = "Previous track"; glyph = "previous" }, $toggle, @{ id = "next"; label = "Next track"; glyph = "next" })
    }, $lists.block)
  } | ConvertTo-Json -Depth 9
} catch {
  Say "Can't reach Spotify" "$($_.Exception.Message)" "warn"
}
