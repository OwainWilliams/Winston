# Lists the Jira tickets assigned to you that are not done, grouped by project.
# Uses the Jira Cloud REST API with your email and an API token.
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

function Say($headline, $detail, $level) {
  @{ headline = $headline; detail = $detail; level = $level } | ConvertTo-Json
  exit
}

$site = "$env:WINSTON_SETTING_SITE".Trim().TrimEnd('/')
$email = "$env:WINSTON_SETTING_EMAIL".Trim()
$token = "$env:WINSTON_SETTING_API_TOKEN".Trim()
if (-not $site -or -not $email -or -not $token) {
  Say "Not set up" "Add your Jira site, email and API token in Settings" "warn"
}
# Accept a bare host name; an explicit http:// or https:// address is used as given.
if ($site -notmatch '^https?://') { $site = "https://$site" }

$auth = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("${email}:$token"))
$headers = @{ Authorization = "Basic $auth"; Accept = "application/json" }

$jql = "assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC"
$fields = "summary,status,priority,project,duedate,updated"
$issues = @()
try {
  $page = ""
  for ($i = 0; $i -lt 3; $i++) {   # up to 300 tickets
    $url = "$site/rest/api/3/search/jql?maxResults=100&fields=$fields&jql=$([uri]::EscapeDataString($jql))$page"
    $r = Invoke-WebRequest $url -Headers $headers -UseBasicParsing -TimeoutSec 30
    $body = [Text.Encoding]::UTF8.GetString($r.RawContentStream.ToArray()) | ConvertFrom-Json
    $issues += @($body.issues)
    if ($body.isLast -or -not $body.nextPageToken) { break }
    $page = "&nextPageToken=$([uri]::EscapeDataString($body.nextPageToken))"
  }
} catch {
  $code = 0
  if ($_.Exception.Response) { $code = [int]$_.Exception.Response.StatusCode }
  if ($code -eq 401) { Say "Can't sign in to Jira" "Check your email and API token in Settings" "warn" }
  if ($code -eq 403) { Say "Jira said no" "That account isn't allowed to search tickets" "warn" }
  if ($code -eq 404) { Say "Can't find Jira" "Check the Jira site in Settings" "warn" }
  Say "Can't reach Jira" "$($_.Exception.Message)" "warn"
}

$dot = " $([char]183) "
$today = (Get-Date).Date
function Ago($text) {
  try {
    $span = (Get-Date) - [DateTimeOffset]::Parse($text).LocalDateTime
    if ($span.TotalMinutes -lt 60) { return "$([int][math]::Max(1, $span.TotalMinutes))m ago" }
    if ($span.TotalHours -lt 24) { return "$([int]$span.TotalHours)h ago" }
    return "$([int]$span.TotalDays)d ago"
  } catch { return "" }
}

$overdue = 0
$rows = foreach ($t in $issues) {
  $f = $t.fields
  $level = "ok"; $chip = ""
  if ($f.duedate) {
    $due = [datetime]::ParseExact($f.duedate, "yyyy-MM-dd", [Globalization.CultureInfo]::InvariantCulture)
    $days = [int]($due - $today).TotalDays
    if ($days -lt 0) { $level = "bad"; $chip = "Overdue $(-$days)d"; $overdue++ }
    elseif ($days -eq 0) { $level = "warn"; $chip = "Due today" }
    elseif ($days -le 2) { $level = "warn"; $chip = "Due in ${days}d" }
    else { $chip = "Due $($due.ToString('d MMM'))" }
  }
  $bits = @($f.status.name, $f.priority.name, (Ago $f.updated)) | Where-Object { $_ }
  $row = @{
    title  = "$($t.key)  $($f.summary)"
    detail = $bits -join $dot
    level  = $level
    url    = "$site/browse/$($t.key)"
  }
  if ($chip) { $row.status = $chip }
  [pscustomobject]@{ project = $f.project.name; key = $f.project.key; row = $row }
}

if (-not $rows) {
  Say "Nothing assigned" "No open tickets are assigned to you" "ok"
}

$groups = @($rows | Group-Object project | Sort-Object @{ e = { $_.Count }; Descending = $true }, Name)
$blocks = @(
  @{ type = "stats"; items = @(
    @{ label = "Open tickets"; value = "$(@($rows).Count)" },
    @{ label = "Projects"; value = "$($groups.Count)" },
    @{ label = "Overdue"; value = "$overdue" }
  ) }
)
if ($groups.Count -gt 1) {
  $blocks += @{ type = "chart"; title = "Tickets by project"; unit = ""
    points = @($groups | ForEach-Object { @{ label = $_.Group[0].key; value = $_.Count } }) }
}
foreach ($g in $groups) {
  $blocks += @{ type = "list"; collapsible = $true; title = "$($g.Name) ($($g.Group[0].key))"; rows = @($g.Group | ForEach-Object { $_.row }) }
}

$count = @($rows).Count
$noun = if ($count -eq 1) { "ticket" } else { "tickets" }
$projects = if ($groups.Count -eq 1) { "1 project" } else { "$($groups.Count) projects" }
$result = @{
  headline = "$count open $noun"
  detail   = if ($overdue) { "$overdue overdue$dot$projects" } else { "Across $projects" }
  level    = if ($overdue) { "warn" } else { "ok" }
  blocks   = $blocks
}
$result | ConvertTo-Json -Depth 8
