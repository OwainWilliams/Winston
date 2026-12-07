# Shows the weather now, the next few hours and the coming days for one place.
# Uses Open-Meteo, which is free and needs no account or key.
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$deg = [char]176

function Say($headline, $detail, $level) {
  @{ headline = $headline; detail = $detail; level = $level } | ConvertTo-Json
  exit
}
function Fetch($url) {
  $r = Invoke-WebRequest $url -UseBasicParsing -TimeoutSec 20
  [Text.Encoding]::UTF8.GetString($r.RawContentStream.ToArray()) | ConvertFrom-Json
}
function Sky($code) {
  switch ([int]$code) {
    0 { "Clear" } 1 { "Mostly clear" } 2 { "Partly cloudy" } 3 { "Overcast" }
    { $_ -in 45, 48 } { "Fog" }
    { $_ -in 51, 53, 55, 56, 57 } { "Drizzle" }
    { $_ -in 61, 80 } { "Light rain" }
    { $_ -in 63, 81 } { "Rain" }
    { $_ -in 65, 82 } { "Heavy rain" }
    { $_ -in 66, 67 } { "Freezing rain" }
    { $_ -in 71, 73, 75, 77, 85, 86 } { "Snow" }
    { $_ -in 95, 96, 99 } { "Thunderstorm" }
    default { "Unknown" }
  }
}

$place = "$env:WINSTON_SETTING_PLACE".Trim()
if (-not $place) { Say "Not set up" "Add your town or city in Settings" "warn" }

try {
  # Look the place up once and remember where it is.
  $file = Join-Path $PSScriptRoot "place.json"
  $spot = $null
  if (Test-Path $file) { try { $spot = Get-Content $file -Raw -Encoding UTF8 | ConvertFrom-Json } catch { } }
  if (-not $spot -or $spot.asked -ne $place) {
    $found = (Fetch "https://geocoding-api.open-meteo.com/v1/search?count=1&name=$([uri]::EscapeDataString($place))").results
    if (-not $found) { Say "Can't find $place" "Check the town or city in Settings" "warn" }
    $spot = [pscustomobject]@{ asked = $place; name = $found[0].name; lat = $found[0].latitude; lon = $found[0].longitude }
    $spot | ConvertTo-Json | Set-Content $file -Encoding UTF8
  }

  $w = Fetch ("https://api.open-meteo.com/v1/forecast?latitude=$($spot.lat)&longitude=$($spot.lon)" +
    "&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m" +
    "&hourly=temperature_2m&forecast_hours=12" +
    "&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset&forecast_days=6" +
    "&wind_speed_unit=mph&timezone=auto")
} catch {
  Say "Can't get the weather" "$($_.Exception.Message)" "warn"
}

$now = $w.current
$temp = [int][math]::Round($now.temperature_2m)
$hours = @(for ($i = 0; $i -lt $w.hourly.time.Count; $i++) {
  @{ label = $w.hourly.time[$i].Substring(11, 2); value = [int][math]::Round($w.hourly.temperature_2m[$i]) }
})
$days = @(for ($i = 1; $i -lt $w.daily.time.Count; $i++) {
  @{
    title  = ([datetime]$w.daily.time[$i]).ToString("dddd d")
    detail = "$(Sky $w.daily.weather_code[$i]), $($w.daily.precipitation_probability_max[$i])% chance of rain"
    status = "$([int][math]::Round($w.daily.temperature_2m_max[$i]))$deg / $([int][math]::Round($w.daily.temperature_2m_min[$i]))$deg"
  }
})

@{
  headline = "$temp${deg}C, $(Sky $now.weather_code)"
  detail   = "$($spot.name), feels like $([int][math]::Round($now.apparent_temperature))$deg"
  level    = "ok"
  blocks   = @(
    @{ type = "stats"; title = "Right now in $($spot.name)"; items = @(
      @{ label = "Temperature"; value = "$temp${deg}C" },
      @{ label = "Feels like"; value = "$([int][math]::Round($now.apparent_temperature))${deg}C" },
      @{ label = "Wind"; value = "$([int][math]::Round($now.wind_speed_10m)) mph" },
      @{ label = "Humidity"; value = "$($now.relative_humidity_2m)%" },
      @{ label = "Today"; value = "$([int][math]::Round($w.daily.temperature_2m_max[0]))$deg / $([int][math]::Round($w.daily.temperature_2m_min[0]))$deg" },
      @{ label = "Chance of rain"; value = "$($w.daily.precipitation_probability_max[0])%" },
      @{ label = "Sunrise"; value = $w.daily.sunrise[0].Substring(11) },
      @{ label = "Sunset"; value = $w.daily.sunset[0].Substring(11) }
    ) },
    @{ type = "chart"; title = "Next 12 hours"; unit = "$deg"; points = $hours },
    @{ type = "list"; title = "Coming days"; rows = $days },
    @{ type = "text"; text = "Weather data by Open-Meteo.com" }
  )
} | ConvertTo-Json -Depth 6
