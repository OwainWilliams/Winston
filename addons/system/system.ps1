# Reports this PC's processor load, memory, drives, uptime and hungriest programs.
$os = Get-CimInstance Win32_OperatingSystem
$chips = @(Get-CimInstance Win32_Processor)

# Windows keeps a running processor figure that is quick to read. If it is
# missing on this PC, ask each processor instead, which takes about a second.
$cpu = $null
try { $cpu = (Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter "Name='_Total'" -ErrorAction Stop).PercentProcessorTime } catch { }
if ($null -eq $cpu) { $cpu = ($chips | Measure-Object LoadPercentage -Average).Average }
$cpu = [int][math]::Round($cpu)
$memTotal = $os.TotalVisibleMemorySize / 1MB   # the values are in KB, so this gives GB
$memUsed = $memTotal - ($os.FreePhysicalMemory / 1MB)
$mem = [int][math]::Round($memUsed / $memTotal * 100)

$up = (Get-Date) - $os.LastBootUpTime
$uptime = if ($up.Days -gt 0) { "$($up.Days)d $($up.Hours)h" } else { "$($up.Hours)h $($up.Minutes)m" }

# Drives
$drives = @()
$worst = 100
foreach ($d in Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3") {
  if (-not $d.Size) { continue }
  $freeGb = [math]::Round($d.FreeSpace / 1GB, 1)
  $totalGb = [math]::Round($d.Size / 1GB, 1)
  $pct = [int][math]::Round($d.FreeSpace / $d.Size * 100)
  if ($pct -lt $worst) { $worst = $pct }
  $l = if ($pct -lt 10) { "bad" } elseif ($pct -lt 20) { "warn" } else { "ok" }
  $drives += @{ title = "Drive $($d.DeviceID)"; detail = "$freeGb GB free of $totalGb GB"; status = "$pct% free"; level = $l }
}

# The five programs using the most memory, with their windows and helpers added together.
$all = @(Get-Process)
$top = @()
$all | Group-Object ProcessName | ForEach-Object {
  [pscustomobject]@{ Name = $_.Name; Count = $_.Count; Bytes = ($_.Group | Measure-Object WorkingSet64 -Sum).Sum }
} | Sort-Object Bytes -Descending | Select-Object -First 5 | ForEach-Object {
  $detail = if ($_.Count -gt 1) { "$($_.Count) processes" } else { "1 process" }
  $top += @{ title = $_.Name; detail = $detail; status = "$([math]::Round($_.Bytes / 1GB, 1)) GB" }
}

# Keep the last 12 readings next to this script, for the charts.
$file = Join-Path $PSScriptRoot "history.json"
$history = @()
if (Test-Path $file) { try { $history = @(Get-Content $file -Raw | ConvertFrom-Json) } catch { $history = @() } }
$history += [pscustomobject]@{ t = (Get-Date -Format "HH:mm"); cpu = $cpu; mem = $mem }
$history = @($history | Select-Object -Last 12)
ConvertTo-Json -InputObject $history | Set-Content $file

$level = "ok"
if ($worst -lt 20 -or $mem -ge 85 -or $cpu -ge 90) { $level = "warn" }
if ($worst -lt 10 -or $mem -ge 95) { $level = "bad" }

$now = @(
  @{ label = "Processor"; value = "$cpu%" },
  @{ label = "Memory"; value = "$mem%" },
  @{ label = "Memory in use"; value = "$([math]::Round($memUsed, 1)) of $([math]::Round($memTotal, 1)) GB" },
  @{ label = "Up for"; value = $uptime },
  @{ label = "Processes"; value = "$($all.Count)" }
)
$battery = @(Get-CimInstance Win32_Battery)
if ($battery.Count -gt 0) { $now += @{ label = "Battery"; value = "$($battery[0].EstimatedChargeRemaining)%" } }

@{
  headline = "CPU $cpu%, memory $mem%"
  detail   = "Up $uptime, lowest drive $worst% free"
  level    = $level
  blocks   = @(
    @{ type = "stats"; title = "Right now"; items = $now },
    @{ type = "chart"; title = "Processor"; unit = "%"; points = @($history | ForEach-Object { @{ label = $_.t; value = $_.cpu } }) },
    @{ type = "chart"; title = "Memory"; unit = "%"; points = @($history | ForEach-Object { @{ label = $_.t; value = $_.mem } }) },
    @{ type = "list"; title = "Drives"; rows = @($drives) },
    @{ type = "list"; title = "Using the most memory"; rows = @($top) },
    @{ type = "stats"; title = "This PC"; items = @(
      @{ label = "Name"; value = $env:COMPUTERNAME },
      @{ label = "Windows"; value = "$($os.Caption) $($os.Version)" },
      @{ label = "Processor"; value = "$($chips[0].Name)" },
      @{ label = "Cores"; value = "$(($chips | Measure-Object NumberOfLogicalProcessors -Sum).Sum)" }
    ) }
  )
} | ConvertTo-Json -Depth 6
