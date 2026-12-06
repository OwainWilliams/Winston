# The smallest useful add-on: read a setting, print a result as JSON.
$name = $env:WINSTON_SETTING_NAME
if (-not $name) { $name = "there" }

$result = @{
  headline = "Hello, $name"
  detail   = "The time is $(Get-Date -Format 'HH:mm')"
  level    = "ok"
}
if ($env:WINSTON_ACTION -eq "wave") { $result.detail = "Winston waves back" }
$result.actions = @(@{ id = "wave"; label = "Wave" })

$result | ConvertTo-Json -Depth 6
