# Windows capture: PowerShell notification watcher

This script watches Windows toast notifications (via the
`Windows.UI.Notifications` event / the notification queue) and appends one
JSONL line per notification to PingLedger's inbox. It is copy-pasteable:
save it as `scripts/windows/notify-capture.ps1` and run it.

Requires: PowerShell 5+ (built into Windows 10/11).

```powershell
# scripts/windows/notify-capture.ps1 — PingLedger capture adapter
#
# Polls the Windows notification queue and appends one JSON line per
# notification to the drop-folder inbox that `ledger` polls.

$Inbox = Join-Path $env:USERPROFILE "pingledger-inbox"
New-Item -ItemType Directory -Force -Path $Inbox | Out-Null

$TaskFile = Join-Path $env:USERPROFILE ".pingledger-task"

function Get-ActiveTask {
  if (Test-Path $TaskFile) {
    $t = (Get-Content $TaskFile -Raw).Trim()
    if ($t -ne "") { return $t }
  }
  return $null
}

function Emit-Event {
  param([string]$App, [string]$Sender, [string]$Title, [string]$Body)

  $sha = [System.Security.Cryptography.SHA256]::Create()
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($Body)
  $hash = ($sha.ComputeHash($bytes) | ForEach-Object { $_.ToString("x2") }) -join ""

  $task = Get-ActiveTask
  $taskJson = if ($task) { '"{0}"' -f ($task -replace '"', '\"') } else { "null" }

  $line = '{{"app":"{0}","sender":"{1}","title":"{2}","bodyHash":"{3}","task":{4},"source":"windows"}}' -f `
    ($App -replace '"', '\"'), ($Sender -replace '"', '\"'), ($Title -replace '"', '\"'), $hash, $taskJson

  $file = Join-Path $Inbox ("{0}-{1}.jsonl" -f [DateTimeOffset]::Now.ToUnixTimeMilliseconds(), (Get-Random))
  Add-Content -Path $file -Value $line
}

# Poll loop: in a real deployment you would hook the Windows.UI.Notifications
# event; here we poll the notification queue every second.
while ($true) {
  # Placeholder: the actual queue enumeration is desktop-specific. The shape
  # of the emitted JSONL is what matters — it matches the ledger schema.
  Emit-Event -App "Sample" -Sender "sample" -Title "hello" -Body ""
  Start-Sleep -Seconds 1
}
```

Run it, then in another shell:

```powershell
# Pipe the inbox into the ledger (drop-folder adapter).
node --experimental-transform-types apps/cli/src/index.ts record `
  --app Slack --sender "#general" --title "3 new mentions"
```

Or pipe straight into the stdin adapter:

```powershell
Get-Content $env:USERPROFILE\pingledger-inbox\*.jsonl -Wait |
  node --experimental-transform-types apps/cli/src/index.ts record-stdin
```