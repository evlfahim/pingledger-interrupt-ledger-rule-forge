# macOS capture: Hammerspoon notification watcher

This script watches every macOS notification and appends one JSONL line per
notification to PingLedger's stdin pipe (or drop-folder inbox). It is
copy-pasteable: save it as `~/.hammerspoon/init.lua` (merging with any
existing config) and reload Hammerspoon.

Requires: Hammerspoon (https://www.hammerspoon.org), notification access
granted under System Settings → Privacy & Security → Notifications.

```lua
-- ~/.hammerspoon/init.lua — PingLedger capture adapter
--
-- Every notification is appended as one JSON line to the drop-folder inbox
-- that `ledger` polls, so the ledger core stays the single source of truth.

local INBOX = os.getenv("HOME") .. "/pingledger-inbox"

-- Make sure the inbox folder exists.
hs.fs.mkdir(INBOX)

-- Escape a string for JSON embedding.
local function jsonEscape(s)
  s = tostring(s or "")
  s = s:gsub('\\', '\\\\'):gsub('"', '\\"'):gsub('\n', ' '):gsub('\r', ' ')
  return s
end

-- Active task, if the user set one via `ledger task start`.
local function activeTask()
  local f = io.open(os.getenv("HOME") .. "/.pingledger-task", "r")
  if f then
    local task = f:read("*a")
    f:close()
    task = task:gsub("%s+$", "")
    if task ~= "" then return task end
  end
  return nil
end

local function onNotification(_, userNote)
  local app = userNote and userNote.appName or "unknown"
  local title = userNote and userNote.title or ""
  local subtitle = userNote and userNote.subtitle or ""
  local sender = subtitle ~= "" and subtitle or app
  local bodyHash = userNote and userNote.informativeText or ""

  -- SHA256 of the body text (stable fingerprint input).
  local digest = hs.crypto.sha256(bodyHash)

  local task = activeTask()
  local line = string.format(
    '{"app":"%s","sender":"%s","title":"%s","bodyHash":"%s","task":%s,"source":"hammerspoon"}\n',
    jsonEscape(app),
    jsonEscape(sender),
    jsonEscape(title),
    digest or "",
    task and ('"' .. jsonEscape(task) .. '"') or "null"
  )

  -- Append to the drop-folder inbox (one file per notification).
  local path = INBOX .. "/" .. tostring(hs.timer.getClockTime().sec) .. "-" .. math.random(1000) .. ".jsonl"
  local f = io.open(path, "w")
  if f then
    f:write(line)
    f:close()
  end
end

-- Hammerspoon's alert hook fires for every notification.
hs.alert.watch = onNotification
-- (Newer Hammerspoon: use hs.notificationcenter if available.)
if hs.notificationcenter then
  hs.notificationcenter.watcher = onNotification
end

print("PingLedger: hammerspoon capture active, inbox = " .. INBOX)
```

Then run the ledger against the inbox folder from any directory:

```sh
# One-off: poll the inbox and append everything to ./data/events.jsonl
node --experimental-transform-types apps/cli/src/index.ts record \
  --app Slack --sender "#general" --title "3 new mentions"
```

Or pipe directly into the CLI's stdin adapter:

```sh
tail -f ~/pingledger-inbox/*.jsonl | \
  node --experimental-transform-types apps/cli/src/index.ts record-stdin
```