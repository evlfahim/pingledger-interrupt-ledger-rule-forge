# PingLedger — Interrupt Ledger & Rule Forge

Local-first ledger that records every notification with its app, time and active task, clusters the noise, and forges the history into one-click mute/defer/batch rules you can backtest against your own past before applying them — and undo afterwards.

## Screenshots

No screenshots yet — the web UI (`http://127.0.0.1:4310`) shows a timeline of
interrupts, cluster cards with one-click mute/defer/batch buttons, a backtest
preview panel and a digest view. Drop PNGs into `docs/screenshots/` and they
will render here as Markdown images.

## Why PingLedger?

| | RescueTime / ActivityWatch | OS Do-Not-Disturb / Focus | PingLedger |
|---|---|---|---|
| Output | Charts and dashboards ("4h 12m in Slack") | All-or-nothing or time-based modes | Executable rules + an append-only decision log |
| Granularity | Per app | Per mode, per time window | Per sender, per pattern, per time window, per task, per burst |
| History | Look at it and stop | Never looks at history | Replays your own past through a candidate rule (backtest) before it applies |
| Reversibility | N/A | Manual | Every suppression is logged and `ledger undo DECISION_ID` reverses it |
| Wrongly muted message | Lost | Lost | "Missed it" flag auto-tightens the offending rule |

The one-line difference: RescueTime tells you Slack interrupts you;
PingLedger turns that same history into a tested rule ("Slack #general before
10:00 → digest at 10:00/13:00/16:00") that actually removes the interrupts.

## Features

- **Append-only JSONL interrupt log** — app, sender, title, body hash,
  timestamp, active task, source adapter. Human-diffable, greppable, no
  lock-in; the optional SQLite index is disposable and rebuildable from the log.
- **Task context** — `ledger task start "write Q3 report"` stamps every
  following interrupt, so rules can be "mute everything except my task X".
- **Normalization + stable fingerprints** — numbers, UUIDs, hashes, paths,
  emoji and counters are stripped, so "3 new mentions" and "17 new mentions"
  collapse into one cluster.
- **Clustering + burst detection** — grouped by app+sender, fingerprint and
  hour-of-day bucket; N interrupts in M minutes count as one burst, not N events.
- **Rule DSL** — declarative JSON matchers (app/sender/fingerprint-regex/
  time-window/task/burst-size) with actions mute | defer-to-digest | batch |
  badge-only | allow, priority ordering and expiry.
- **One-click rule forge** — every cluster card offers "mute this", "digest
  this", "batch this"; the UI never hand-writes JSON.
- **Backtester** — replays the last N days through a candidate rule and reports
  suppressed count, distinct senders touched and a 0–1 false-suppression risk
  score; `apply` refuses risky rules above the review threshold unless forced.
- **Decision engine + undo** — every notification gets allow/mute/defer/batch
  plus a human-readable reason in an append-only decision log; `ledger undo`
  reverses any decision.
- **Digest view** — deferred items grouped by cluster into a readable
  morning/afternoon/evening brief, exported as Markdown or CSV.
- **"Missed it" feedback loop** — marking a suppressed item important
  auto-tightens the offending rule and reports threshold drift over time.
- **Capture adapters behind one interface** — drop-folder inbox watcher, stdin
  JSONL pipe (for scripts/Keyboard Maestro/Hammerspoon), manual quick-capture
  CLI, and a deterministic fake adapter for tests.
- **Portable by construction** — single `data/` folder, SHA256 for every
  release zip, `THIRD-PARTY-NOTICES.md`, and a documented schema-compatibility
  policy (`docs/compatibility.md`).
- **Browser-extension adapter (MV3)** — reuses the exact same core bundle, so
  desktop and web interrupts share one ledger and one rule set.

## Install and run (quick start)

Requirements: Node 22+ and pnpm 9+.

```sh
pnpm install          # install the workspace
pnpm test             # run all vitest suites
pnpm e2e              # end-to-end CLI check in a temp sandbox
pnpm build            # bundle core, web and ext with esbuild
pnpm typecheck        # tsc --noEmit across all packages
pnpm release          # package release/pingledger-VERSION.zip + SHA256SUMS
pnpm release:check    # verify portability & release hygiene end-to-end
pnpm docs:check       # verify this README covers all required sections
```

Everything the CLI and the web server write lives in a single portable `./data`
folder next to wherever you run them (`events.jsonl`, `decisions.jsonl`,
`rules.json`, `task.json`, digests, `export.json`). Copying that folder is a
complete backup; it is gitignored so local data is never committed.

### Running the CLI

Run the CLI from source with Node 22 type-stripping plus the workspace
resolver (`scripts/ts-resolve.mjs`), exactly how `scripts/e2e.mjs` spawns it:

```sh
node --experimental-transform-types \
  --import 'data:text/javascript,import{register}from"node:module";import{pathToFileURL}from"node:url";register("file:///ABSOLUTE/PATH/TO/scripts/ts-resolve.mjs",pathToFileURL("./"));' \
  apps/cli/src/index.ts COMMAND
```

Replace `ABSOLUTE/PATH/TO` with this repo's absolute path (the e2e script
substitutes the real path at runtime). The full command surface:

```sh
ledger task start "write Q3 report"          # stamps every following interrupt
ledger task stop
ledger record --app Slack --sender "#general" --title "3 new mentions" [--body B] [--task X]
ledger clusters [--limit N]                  # cluster cards with keys
ledger propose --cluster KEY --action mute|defer|batch|badge-only|allow [--name N]
                                            # forges a rule + backtests it against history
ledger apply [--force]                       # applies rules, records one decision per event
ledger digest [--format md|csv]              # exports deferred items into ./data
ledger missed --event ID                     # mark a suppressed item important (auto-tightens)
ledger undo DECISION_ID                      # reverses a decision
ledger export                                # dumps events+decisions+rules to ./data/export.json
```

### Running the web UI

The web UI and its local HTTP API share the same `./data` folder:

```sh
pnpm --filter web build                      # → apps/web/dist/{index.html,web.js}
node --experimental-transform-types apps/web/src/server.ts   # serves http://127.0.0.1:4310
```

## Tests

```sh
pnpm test         # 12 vitest suites, 132 unit tests (core, web API)
pnpm e2e          # real CLI in a fresh OS-temp sandbox: seed → cluster →
                  # propose → apply → digest → missed → undo → export,
                  # including a forged-rule suppression + undo round-trip
pnpm typecheck    # tsc --noEmit across all four packages
pnpm release:check  # portability & release hygiene (23 checks)
pnpm docs:check      # README/manifest documentation checks (28 checks)
```

## Per-OS capture setup

PingLedger captures through adapters behind one `CaptureAdapter` interface
(`packages/core/src/capture.ts`): a drop-folder inbox watcher, a stdin JSONL
pipe, manual quick-capture (`ledger record`), and a deterministic fake for
tests. Wire the OS-level notification source into one of the first two:

### macOS

Use a notification-grabbing script (Hammerspoon, Keyboard Maestro, or a
`log stream` filter) to pipe JSONL into the CLI's stdin adapter. A complete,
copy-pasteable Hammerspoon watcher lives in
[`scripts/macos/hammerspoon-capture.md`](scripts/macos/hammerspoon-capture.md):

```sh
# Hammerspoon: on each notification, append one JSON line to the inbox
# (full init.lua in scripts/macos/hammerspoon-capture.md)
hs -c 'dofile(os.getenv("HOME") .. "/.hammerspoon/init.lua")'
# then drain the inbox the watcher writes into the ledger's stdin adapter:
tail -f ~/pingledger-inbox/*.jsonl | \
  node --experimental-transform-types apps/cli/src/index.ts record-stdin
# or drop JSONL files into the watched inbox folder:
echo '{"app":"Slack","sender":"#general","title":"3 new mentions"}' > ~/pingledger-inbox/$(date +%s).jsonl
```

Grant the script notification access under System Settings → Privacy &
Security → Notifications.

Enforcement (turning rules into real Focus suppression) uses the
[`shortcuts` CLI](scripts/macos/PingLedger.shortcut.md) — create the
`PingLedger Mute` Shortcuts action once, then `ledger apply --enforce`.

### Linux

Pipe your notification daemon's events (e.g. `dunstify`, `notify-osd`, or a
`dbus-monitor` filter for `org.freedesktop.Notifications`) as JSONL. A
complete, copy-pasteable dbus watcher lives in
[`scripts/linux/dbus-capture.sh`](scripts/linux/dbus-capture.sh):

```sh
./scripts/linux/dbus-capture.sh &   # watches Notify signals → ~/pingledger-inbox
# or pipe a daemon's JSONL straight into the stdin adapter:
dbus-monitor --session "type='signal',interface='org.freedesktop.Notifications'" \
  | your-parser.sh \
  | node --experimental-transform-types apps/cli/src/index.ts record-stdin
```

Or drop one JSONL file per notification into the inbox folder the drop-folder
adapter polls. Enforcement toggles KDE Do-Not-Disturb via `gdbus`
([scripts/linux/PingLedger.dnd.md](scripts/linux/PingLedger.dnd.md)).

### Windows

Use a PowerShell notification-listener script that writes JSONL, then either
pipe it to stdin or drop files into the inbox folder. A copy-pasteable
watcher lives in [`scripts/windows/notify-capture.ps1`](scripts/windows/notify-capture.ps1):

```powershell
'{"app":"Slack","sender":"#general","title":"3 new mentions"}' |
  Out-File -Append $env:USERPROFILE\pingledger-inbox\notify.jsonl
```

Enforcement writes a reversible per-action suppression flag into the
registry ([scripts/windows/PingLedger.enforce.md](scripts/windows/PingLedger.enforce.md)).

### Any OS (manual)

`ledger record --app A --sender S --title T` is the quick-capture adapter —
bind it to a global hotkey or a shell alias for one-keystroke capture.

## Rule examples

Rules are declarative JSON (`packages/core/src/rules.ts`). Every present
matcher must match; absent matchers are wildcards. Rules are evaluated in
priority order (higher first); the first match wins; expired rules never
match. You normally forge them with `ledger propose` or the UI's one-click
buttons — never by hand — but the shape is:

```json
{
  "schema": 1,
  "rules": [
    {
      "id": "rule-0001",
      "name": "Slack #general before 10:00 -> digest",
      "match": {
        "app": "Slack",
        "sender": "#general",
        "titleRegex": "new mentions",
        "timeWindow": { "startHour": 0, "endHour": 10 },
        "task": null,
        "minBurst": 3
      },
      "action": { "type": "defer", "digestAt": [10, 13, 16] },
      "priority": 10,
      "createdAt": 1733011200000,
      "expiresAt": null
    },
    {
      "id": "rule-0002",
      "name": "Mute CI bot unless urgent",
      "match": { "app": "GitHub", "sender": "ci-bot", "excludeTitle": ["urgent", "deadline"] },
      "action": { "type": "mute" },
      "priority": 20,
      "createdAt": 1733011200000,
      "expiresAt": null
    }
  ]
}
```

Matchers: `app`, `sender`, `titleRegex` (substring), `excludeTitle` (list of
exclusions, used by the "missed it" feedback loop), `fingerprint`
(normalized-title hash), `timeWindow` (local hours, wraps past midnight when
`startHour > endHour`), `task` (`null` = no active task, string = exact),
`minBurst`. Actions: `mute | defer | batch | badge-only | allow`, with
optional sorted `digestAt` hours for `defer` (default `[9, 13, 17]`).

Every `propose` runs the backtester first: suppressed count, distinct senders
touched, and a 0–1 risk score (urgent keywords, one-off senders, first-seen
senders). `apply` refuses rules above the review threshold (0.5) unless
`--force` is given.

## Plugin contract

All logic lives in `@pingledger/core` as pure ESM with zero imports of
`node:*`, `dom`, or any UI library. To wrap PingLedger as a plugin for any
host (a browser extension host, an editor, a workshop KV host):

1. Bundle the core into a single file:
   `esbuild packages/core/src/index.ts --bundle --format=esm --outfile=core.mjs`
2. Supply the four ports (see below).
3. Describe the plugin with a `plugin.manifest.json` so any host can load it
   without touching core code:

```json
{
  "name": "pingledger",
  "version": "0.1.0",
  "entry": "core.mjs",
  "ports": ["Store", "Clock", "CaptureAdapter", "RuleHost"],
  "permissions": ["storage"],
  "viewModels": ["Cluster", "Decision", "BacktestReport"]
}
```

The manifest declares the entry module, which ports the host must inject,
which host permissions the plugin needs, and the view-model schema
(`Cluster[]`, `Decision`, `BacktestReport`) the host renders against — or the
host mounts `apps/web` in an iframe instead.

## Swapping the ports

The core defines four injected ports; every consumer (CLI, web server, MV3
extension) is a thin host that passes adapters in and renders the returned
view-models:

- **`Store`** — append/replay/query over the event log. The port is
  `LogStorage` (`packages/core/src/log.ts`): `appendLine`/`load`. Swap it by
  implementing the interface: `MemoryLogStorage` (tests), the node:fs-backed
  JSONL store (CLI/web, `./data`), the disposable `node:sqlite` index
  (`packages/core/src/sqlite.ts`, rebuildable purely from the JSONL log), or
  `ChromeLogStorage` (`apps/ext/src/chrome-store.ts`, backed by
  `chrome.storage.local` with write-through mirroring).
- **`Clock`** — `now(): number`. Swap `FixedClock` for deterministic replays
  and tests in for `Date.now()` in production.
- **`CaptureAdapter`** — `start(onEvent)` / `stop()` / `running`. Swap the
  source by implementing the interface: `DropFolderInboxAdapter` (via an
  `InboxPort`), `StdinJsonlAdapter` (via a `LineSource` port),
  `QuickCaptureAdapter` (CLI `record`), `NotificationsCaptureAdapter` (MV3
  `chrome.notifications.onShown`), or `FakeCaptureAdapter` (scripted,
  deterministic, for tests). `pipeAdapterToStore` wires any adapter to a
  store.
- **`RuleHost`** — apply/undo/digest enforcement port
  (`packages/core/src/host.ts`). Two implementations ship: `RecordingRuleHost`
  (in-memory, for tests and log-only hosts) and `OsRuleHost` (real OS
  enforcement through an injected `CommandRunner`: macOS `shortcuts run`
  Focus toggle, Linux `gdbus` KDE DND, Windows registry flag; digests via
  `osascript`/`notify-send`/PowerShell). The CLI wires `OsRuleHost` with
  `child_process` behind `ledger apply --enforce`; a plugin host implements
  the same port against its own KV or event bus.

The UI is swappable the same way: `apps/web` renders against a `LedgerApi`
port with two implementations — `HttpLedgerApi` (fetch against the local
server) and `MemoryLedgerApi` (deterministic demo data). A plugin host either
implements `LedgerApi` against its own backend or renders the exported
view-models with its own components.

## Workspace layout

```
packages/core   pure, DOM-free ESM core (Store/Clock/CaptureAdapter/RuleHost ports)
apps/cli        ledger CLI (record/task/clusters/propose/apply/digest/missed/undo/export)
apps/web        zero-framework vanilla-TS single page UI + local HTTP API (:4310)
apps/ext        MV3 browser extension adapter (chrome.storage-backed Store)
scripts/        e2e, esbuild, release, release-check, docs-check
docs/           compatibility.md (schema-migration policy)
```

## Portability & releases

PingLedger is portable by construction (habits borrowed from the ICMP
PingLedger):

- **Single-folder `data/`** — all state lives in one `data/` folder next to
  wherever you run the CLI or server. It is gitignored — local data is never
  committed.
- **`pnpm release`** (`scripts/release.mjs`) packages a portable zip into
  `release/pingledger-VERSION.zip` (gitignored) containing the source,
  docs, an esbuild-bundled `@pingledger/core` under `node_modules/`, and an
  empty `data/` placeholder — unzip anywhere writable and run.
- **SHA256 for every release** — `release/SHA256SUMS` holds the SHA256 of the
  packaged zip; verify with `sha256sum -c release/SHA256SUMS`.
- **`THIRD-PARTY-NOTICES.md`** — runtime dependencies (Node built-ins only at
  runtime; esbuild/typescript/vitest for development) and prior art.
- **`docs/compatibility.md`** — the schema-migration policy: versioned
  artifacts, additive-vs-breaking rules, one-way explicit migration, and the
  disposable SQLite index.

`pnpm release:check` (`scripts/release-check.mjs`) verifies all of the above:
docs exist, `data/` and `release/` are gitignored, packaging works, the zip
contains the required files, `SHA256SUMS` matches, and the unzipped folder
runs the CLI from a fresh directory.

## Browser extension (MV3)

`apps/ext` is an MV3 extension that feeds the same core ledger:

- `src/manifest.json` — MV3 manifest (service worker `background.js`,
  `notifications` permission).
- `src/chrome-store.ts` — `ChromeLogStorage`: a `LogStorage` port backed by
  `chrome.storage.local` (write-through mirror + `load()` hydration, so the
  core's synchronous port contract is preserved).
- `src/notifications-adapter.ts` — `NotificationsCaptureAdapter`: implements
  the core `CaptureAdapter` on `chrome.notifications.onShown`, converts each
  shown notification into a ledger event (app/sender/title, FNV-1a body hash)
  and updates the toolbar badge with the captured count. All chrome APIs are
  injected as ports, so the adapter is testable with fakes.
- `src/background.ts` — wires storage → `JsonlLogStore` → adapter.

Build and load it in Chrome (`chrome://extensions` → Load unpacked):

```sh
pnpm --filter ext build   # → apps/ext/dist/{background.js,manifest.json}
```

## Architecture notes

Step 2 defines the interrupt event schema (`packages/core/src/schema.ts`) and
the append-only JSONL log store (`packages/core/src/log.ts`) with injected
Clock and a `LogStorage` port (in-memory implementation included;
corrupt-line recovery on replay). Step 3 adds the optional disposable SQLite
index (`packages/core/src/sqlite.ts`) that rebuilds purely from the JSONL log.

Step 5 adds normalization and stable fingerprinting
(`packages/core/src/normalize.ts`): NFKC normalize, strip URLs, paths, UUIDs,
long hex hashes, emoji and counters, lowercase, tokenize, then fingerprint
with a versioned FNV-1a 32-bit hash (`fp1-xxxxxxxx`). Golden-file cases live
in `packages/core/test/golden/normalize.golden.json` (regenerate with
`GOLDEN_UPDATE=1 pnpm vitest run packages/core/test/normalize.test.ts`).

Step 6 adds clustering and burst detection (`packages/core/src/cluster.ts`):
`clusterEvents(events, options)` groups events by (app, sender, title
fingerprint, local hour bucket) into `Cluster` cards, sorted by count
descending; consecutive events within `burstWindowMs` (default 5 minutes)
merge into one `Burst`. Tested over a deterministic seeded 500-event fixture
(LCG, seed 42): 24 expected clusters, a 12-event storm in one burst, and a
10-minute gap split into two bursts.

Step 9 adds the decision engine (`packages/core/src/decide.ts`):
`decideInterrupt(event, rules, options)` finds the first matching rule and
returns a `DecisionDraft` — the action plus a human-readable reason.
`DecisionLogStore` is an append-only JSONL decision log: `record` appends
`decide` entries, `undo` appends `undo` entries that reverse the current
decision for an event.

The "missed it" feedback loop (`packages/core/src/feedback.ts`) is the safety
valve: `markMissed` appends to an append-only feedback log, undoes the
offending decision, auto-tightens the offending rule (urgent keywords
excluded via `excludeTitle`, priority bumped, up to 3 tightenings), and
reports threshold drift (`riskAfter - riskBefore`, `stillRisky` flag).
`thresholdDrift()` aggregates the feedback log into a drift report.

See SENTRY-PLAN.md for the full roadmap and CHANGELOG.md for release history.