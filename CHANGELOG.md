# Changelog

All notable changes to PingLedger are documented in this file.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versions follow [SemVer](https://semver.org/).

## [0.1.0] — initial release

Local-first interrupt ledger that turns notification history into tested
mute/defer/batch rules.

### Added

- **Append-only JSONL interrupt log** — records app, sender, title, body hash,
  timestamp, active task and source adapter; corrupt-line recovery on replay;
  disposable `node:sqlite` index rebuildable purely from the log.
- **Task context** — `ledger task start/stop` stamps every following
  interrupt so rules can match on the active task.
- **Normalization + stable fingerprinting** — NFKC normalize; strips URLs,
  paths, UUIDs, long hex hashes, emoji and counters; versioned FNV-1a
  fingerprint (`fp1-…`) with golden-file test cases.
- **Clustering + burst detection** — clusters by app+sender, fingerprint and
  hour-of-day bucket; consecutive events within a 5-minute window merge into
  one burst.
- **Rule DSL** — declarative JSON rules with matchers (app, sender,
  titleRegex, excludeTitle, fingerprint, timeWindow, task, minBurst) and
  actions (mute, defer-to-digest, batch, badge-only, allow), priority
  ordering, expiry and serialize round-trip.
- **One-click rule forge** — `ledger propose` and the web UI's cluster-card
  buttons forge rules from history; the UI never hand-writes JSON.
- **Backtester** — replays history through a candidate rule and reports
  suppressed count, distinct senders touched and a 0–1 false-suppression risk
  score; `apply` refuses rules above the 0.5 review threshold unless `--force`.
- **Decision engine + undo** — append-only decision log with allow/mute/
  defer/batch decisions and human-readable reasons; `ledger undo` reverses
  any decision.
- **Digest view** — deferred items grouped by cluster into a morning/
  afternoon/evening brief, exported as Markdown or CSV.
- **"Missed it" feedback loop** — marking a suppressed item important undoes
  the decision, auto-tightens the offending rule (urgent-keyword exclusions,
  priority bump, up to 3 tightenings) and reports threshold drift.
- **Capture adapters** — drop-folder inbox watcher, stdin JSONL pipe, manual
  quick-capture CLI and a deterministic fake adapter, all behind one
  `CaptureAdapter` interface.
- **CLI** — `record`, `record-stdin`, `task`, `clusters`, `propose`, `apply`,
  `digest`, `missed`, `undo`, `export`, writing to a single portable `./data`
  folder.
- **Web UI + local HTTP API** — zero-framework vanilla-TS single page
  (timeline, cluster cards with one-click actions, backtest preview, digest
  view) served by a small Node http server on `127.0.0.1:4310` with
  `/events`, `/clusters`, `/propose`, `/backtest`, `/apply`, `/undo`,
  `/digest` endpoints.
- **MV3 browser extension** — `chrome.notifications.onShown` capture adapter
  and `chrome.storage.local`-backed Store reusing the exact same core bundle.
- **Real OS enforcement (`OsRuleHost`)** — macOS Focus via the `shortcuts`
  CLI, Linux KDE Do-Not-Disturb via `gdbus`, Windows registry suppression
  flag; digests via `osascript`/`notify-send`/PowerShell; committed
  copy-pasteable Hammerspoon/dbus/PowerShell capture scripts.
- **Portability & release hygiene** — single-folder `data/`, SHA256 for every
  release zip (`release/SHA256SUMS`), `THIRD-PARTY-NOTICES.md`, and
  `docs/compatibility.md` schema-migration policy; `pnpm release:check`
  verifies all of it.
- **Plugin contract** — pure ESM core with four injected ports (Store, Clock,
  CaptureAdapter, RuleHost) and a root `plugin.manifest.json` (name, version,
  entry, ports, permissions, viewModels) so any host can load PingLedger
  without touching core code.
- **Tests & checks** — 12 vitest suites (132 tests), an end-to-end CLI check
  in a fresh OS-temp sandbox (including a forged-rule suppression + undo
  round-trip), `pnpm typecheck`, `pnpm release:check` and `pnpm docs:check`.