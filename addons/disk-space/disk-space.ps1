# Reports free space on every fixed drive and warns when one is running low.
$drives = Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3"
$rows = @()
$points = @()
$worst = 100

foreach ($d in $drives) {
  if (-not $d.Size) { continue }
  $freeGb = [math]::Round($d.FreeSpace / 1GB, 1)
  $totalGb = [math]::Round($d.Size / 1GB, 1)
  $pct = [int][math]::Round($d.FreeSpace / $d.Size * 100)
  if ($pct -lt $worst) { $worst = $pct }
  $level = if ($pct -lt 10) { "bad" } elseif ($pct -lt 20) { "warn" } else { "ok" }
  $rows += @{ title = "Drive $($d.DeviceID)"; detail = "$freeGb GB free of $totalGb GB"; status = "$pct% free"; level = $level }
  $points += @{ label = $d.DeviceID; value = $pct }
}

$level = if ($worst -lt 10) { "bad" } elseif ($worst -lt 20) { "warn" } else { "ok" }
@{
  headline = "$worst% free"
  detail   = "Lowest of $($rows.Count) drive(s)"
  level    = $level
  blocks   = @(
    @{ type = "list"; title = "Drives"; rows = @($rows) },
    @{ type = "chart"; title = "Free space"; unit = "%"; points = @($points) }
  )
} | ConvertTo-Json -Depth 6
