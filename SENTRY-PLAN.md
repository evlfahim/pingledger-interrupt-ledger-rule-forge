# PingLedger — Interrupt Ledger & Rule Forge

> A local-first ledger that records every notification with its app, time and active task, clusters the noise, and forges the history into one-click mute/defer/batch rules you can backtest against your own past before you apply them — and undo afterwards.

Task: PingLedger: local-first interrupt ledger that records each notification with app, time and task, clusters them and ends in a one-click mute/defer/batch rule; better than RescueTime/ActivityWatch by turning history into rules instead of charts, later a browser extension #productivity #web #browser _(idea from Jarvis)_

## Why it is better than what exists
- RescueTime: reports '4h 12m in Slack' and stops; PingLedger turns that same history into a tested rule ('Slack #general before 10:00 → digest at 10:00/13:00/16:00') that actually removes the interrupts.
- ActivityWatch: excellent window/app telemetry but the output is charts and dashboards; PingLedger's output is executable rules plus a decision log, with charts demoted to a debug view.
- BeautyAppears/pingledger (the ICMP monitor of the same name): steals nothing but its best habits — portable single-folder `data/`, SQLite history, SHA256'd release ZIP, THIRD-PARTY-NOTICES, and an explicit docs/compatibility.md migration policy — while filling its gap of 'history you can only look at' with rule synthesis and replay.
- OS Do-Not-Disturb / Focus modes: all-or-nothing and time-based; PingLedger is per-sender, per-pattern, per-time-window, per-task, and every suppression is logged and reversible.
- Notification triage apps that just archive: PingLedger keeps a 'missed it' flag so a wrongly-suppressed urgent message tightens the rule automatically instead of being lost forever.
- Browser 'quiet tab' extensions: they only see one tab; the ledger core is capture-adapter based, so desktop notifications, a drop-folder inbox and (later) Chrome notifications feed one schema and one rule set.

## Features
- Append-only JSONL interrupt log (app, sender, title, body hash, timestamp, active task, source adapter) — human-diffable, greppable, no lock-in, SQLite index is disposable and rebuildable.
- Task context: `ledger task start "write Q3 report"` stamps every following interrupt, so rules can be 'mute everything except my task X'.
- Normalization + stable fingerprints: numbers, UUIDs, hashes, paths, emoji and counters stripped so '3 new mentions' and '17 new mentions' collapse into one cluster.
- Clustering by app+sender, fingerprint, hour-of-day bucket and burst detection (N interrupts in M minutes = one burst, not N events).
- Rule DSL (declarative JSON): matchers on app/sender/fingerprint-regex/time-window/task/burst-size; actions mute | defer-to-digest | batch | badge-only | allow, with priority and expiry.
- One-click rule forge: every cluster card offers 'mute this', 'digest this', 'batch this' — the UI never hand-writes JSON.
- Backtester: replays the last N days through a candidate rule and reports suppressed count, distinct senders touched, and a false-suppression risk score (one-off senders, keywords like urgent/deadline/interview, first-seen senders) with a mandatory review threshold.
- Decision engine with an append-only decision log: every notification gets allow/mute/defer/batch plus a human-readable reason, and `ledger undo <id>` reverses it.
- Digest view: deferred items grouped by cluster into a readable morning/afternoon/evening brief exported as Markdown or CSV.
- 'Missed it' feedback loop: marking a suppressed item important auto-tightens the offending rule and reports threshold drift over time.
- Capture adapters behind one interface: drop-folder inbox watcher, stdin JSONL pipe (for scripts/Keyboard Maestro/Hammerspoon), manual quick-capture CLI, and a fake adapter for deterministic tests.
- Portable by construction: unzip anywhere writable, `data/` created next to it, SHA256 for every release, documented schema-compatibility policy for upgrades.
- Browser-extension adapter (MV3) reusing the exact same core bundle, so desktop and web interrupts share one ledger and one rule set.

## Stack
TypeScript on Node 22 in a pnpm workspace (packages/core, apps/cli, apps/web, apps/ext), vitest for tests, esbuild for bundling. Source of truth is an append-only JSONL event log with an optional node:sqlite index (no native build step, no paid services, no network calls). UI is a zero-framework vanilla-TS single page served by a ~100-line Node http server; the core is DOM-free ESM so the same bundle loads in the extension.

## Becoming a plugin
All logic lives in `@pingledger/core` as pure ESM with four injected ports — `Store` (append/replay/query), `Clock`, `CaptureAdapter`, and `RuleHost` (apply/undo/digest sink) — and zero imports of `node:*`, `dom`, or any UI library. The CLI and the web app are both thin consumers that only pass adapters in and render the returned view-models (`Cluster[]`, `Decision`, `BacktestReport`). To wrap it as a plugin: (1) `esbuild packages/core/src/index.ts --bundle --format=esm` into a single file; (2) supply a host store adapter (chrome.storage.local / IndexedDB / the workshop host's own KV); (3) supply a capture adapter (MV3 `chrome.notifications.onShown` + badge/tab counters, or the host's event bus); (4) render with the host's components against the exported view-model API, or mount `apps/web` in an iframe. A `plugin.manifest.json` (name, entry, ports, permissions, view-model schema) makes it loadable by any host without touching core code.

## Steps
- [x] 1. Scaffold the pnpm workspace (packages/core, apps/cli, apps/web, apps/ext), tsconfig, esbuild config, vitest, and one smoke test that imports core; check: `pnpm test` passes.
- [x] 2. Define the interrupt event schema and the append-only JSONL log store (append, replay, tail, corrupt-line recovery) with injected Clock; check: `pnpm vitest run packages/core/test/log.test.ts`.
- [x] 3. Add the optional node:sqlite index adapter that rebuilds purely from the JSONL log; check: `pnpm vitest run packages/core/test/index.test.ts` asserts index-query results equal log-replay results.
- [x] 4. Implement capture adapters behind one interface — drop-folder inbox watcher, stdin JSONL pipe, manual quick-capture, and a deterministic fake adapter; check: `pnpm vitest run packages/core/test/capture.test.ts`.
- [x] 5. Implement normalization and stable fingerprinting (strip numbers, UUIDs, hashes, paths, counters, emoji; tokenize; hash) with golden-file cases; check: `pnpm vitest run packages/core/test/normalize.test.ts`.
- [x] 6. Implement clustering (app+sender, fingerprint, hour-of-day bucket) plus burst detection over a seeded 500-event fixture; check: `pnpm vitest run packages/core/test/cluster.test.ts` asserts expected cluster count and burst grouping.
- [x] 7. Implement the rule DSL: JSON schema, parse/validate, priority ordering, expiry, and serialize round-trip; check: `pnpm vitest run packages/core/test/rules.test.ts`.
- [x] 8. Implement the backtester that replays history through a candidate rule and computes suppressed count, distinct senders touched, and a false-suppression risk score with a review threshold; check: `pnpm vitest run packages/core/test/backtest.test.ts`.
- [x] 9. Implement the decision engine (allow/mute/defer/batch + reason), the append-only decision log, and `undo`; check: `pnpm vitest run packages/core/test/decide.test.ts` including undo restoring the original decision.
- [x] 10. Build the CLI (`record`, `task`, `clusters`, `propose`, `apply`, `digest`, `missed`, `undo`, `export`) writing to `./data`; check: `pnpm e2e` seeds, clusters, proposes, applies and asserts a digest file exists.
- [x] 11. Build the web UI: timeline, cluster cards with one-click mute/defer/batch buttons, backtest preview panel, and digest view; check: `pnpm --filter web build` then `curl -s localhost:4310 | head -1` returns HTML.
- [x] 12. Add the local same-origin HTTP API (`/events`, `/clusters`, `/propose`, `/backtest`, `/apply`, `/undo`, `/digest`) wiring UI to core; check: `pnpm vitest run apps/web/test/api.test.ts`.
- [x] 13. Implement the 'missed it' feedback loop that marks suppressed items important, auto-tightens the offending rule, and reports threshold drift; check: `pnpm vitest run packages/core/test/feedback.test.ts`.
- [x] 14. Add the MV3 extension adapter skeleton (manifest, notifications/badge capture adapter, chrome.storage-backed Store, bundled core ESM); check: `pnpm --filter ext build && node -e "JSON.parse(require('fs').readFileSync('apps/ext/dist/manifest.json'))"`.
- [x] 15. Add portability and release hygiene borrowed from the ICMP PingLedger: single-folder `data/`, SHA256 of the packaged zip, THIRD-PARTY-NOTICES.md, and docs/compatibility.md schema-migration policy; check: `pnpm release:check`.
- [x] 16. Write README.md with run instructions, per-OS capture setup, rule examples, the plugin.manifest.json contract and how to swap Store/CaptureAdapter/UI; check: `pnpm docs:check` verifies all sections exist and no code fence is truncated.
- [x] 17. Ship a real RuleHost that enforces suppression (macOS Focus/`shortcuts` CLI, Linux dbus/kde DND, Windows) plus committed, copy-pasteable Hammerspoon/dbus capture scripts, so the core claim is demonstrated rather than delegated to the user.
- [x] 18. Create `plugin.manifest.json` at repo root with fields: name, version, entry, ports, permissions, viewModels — matching the schema documented in README's Plugin contract section. Check: `node -e "JSON.parse(require('fs').readFileSync('plugin.manifest.json'))"` succeeds and `node -e "const m=JSON.parse(require('fs').readFileSync('plugin.manifest.json')); ['name','version','entry','ports','permissions','viewModels'].forEach(k=>{if(!m[k])throw k})"` passes.
- [x] 19. Fix README placeholders: replace `'<ts-resolve loader>'` (line ~32) with the actual `--import` data-URL expression used by `scripts/e2e.mjs` line 35, and replace `hs -c '...'` (line ~76) with a real Hammerspoon command referencing the committed `scripts/macos/hammerspoon-capture.md` script. Also add a `## Windows` section heading if missing. Check: `grep -cP '<[a-z].*?>' README.md` returns 0 and `grep -c '## Windows' README.md` returns ≥1.
- [ ] 20. Update `scripts/docs-check.mjs` to: (a) assert `plugin.manifest.json` exists and is valid JSON with required fields (name, version, entry, ports, permissions, viewModels), (b) assert README has no angle-bracket placeholder patterns like `<ts-resolve loader>`, (c) assert a Windows section heading exists in README. Check: `pnpm docs:check` exits 0.
- [ ] 21. Run `pnpm docs:check`, `pnpm test`, and `pnpm e2e` to confirm all pass with the new manifest, fixed README, and updated docs-check. Check: all three commands exit 0.
- [ ] 22. Stop committing apps/web/data/*.jsonl and release/*.zip (or make .gitignore genuinely cover them) and add a release:check assertion that no local data or build artifacts are tracked.
- [ ] 23. Run `pnpm test`, `pnpm e2e`, `pnpm build`, `pnpm typecheck` and paste the real output into SENTRY-LOG.md, and add an e2e assertion that a forged rule suppresses a matching seeded event end-to-end with undo restoring it.
