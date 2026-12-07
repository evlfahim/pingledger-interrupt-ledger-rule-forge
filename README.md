# PingLedger — Interrupt Ledger & Rule Forge

Local-first ledger that records every notification with its app, time and active task,
clusters the noise, and forges the history into one-click mute/defer/batch rules you can
backtest against your own past before applying them — and undo afterwards.

## Workspace layout

```
packages/core   pure, DOM-free ESM core (Store/Clock/CaptureAdapter/RuleHost ports)
apps/cli        ledger CLI (commands arrive in step 10)
apps/web        zero-framework vanilla-TS single page UI (step 11)
apps/ext        MV3 browser extension adapter (step 14)
```

## Requirements

- Node 22+
- pnpm 9+

## Setup

```sh
pnpm install
```

## Commands

```sh
pnpm test        # run all vitest suites
pnpm e2e         # end-to-end CLI check (seeds → clusters → propose → apply → digest)
pnpm build       # bundle web, ext and core with esbuild
pnpm typecheck   # tsc --noEmit across all packages
pnpm release     # package release/pingledger-<version>.zip + SHA256SUMS
pnpm release:check # verify portability & release hygiene end-to-end
```

## CLI

The `ledger` CLI (`apps/cli/src/index.ts`) is a thin consumer of the core and
writes everything to a portable `./data` folder next to the working directory:

```sh
ledger task start "write Q3 report"          # stamps every following interrupt
ledger record --app Slack --sender "#general" --title "3 new mentions" [--body B]
ledger clusters [--limit N]                  # cluster cards with keys
ledger propose --cluster <key> --action mute|defer|batch|badge-only|allow
                                             # forges a rule + backtests it
ledger apply [--force]                       # applies rules, records decisions
ledger digest [--format md|csv]              # exports deferred items to data/
ledger missed --event <id>                   # auto-tightens the offending rule
ledger undo <decisionId>                     # reverses a decision
ledger export                                # dumps events+decisions+rules
```

Run it from source with `node --experimental-transform-types apps/cli/src/index.ts …`
(the `pnpm e2e` script does this via `scripts/ts-resolve.mjs`).

## Portability & releases

PingLedger is portable by construction (habits borrowed from the ICMP
PingLedger):

- **Single-folder `data/`** — all state (`events.jsonl`, `decisions.jsonl`,
  `rules.json`, `task.json`, digests, `export.json`) lives in one `data/`
  folder next to wherever you run the CLI or server. Copying that folder is a
  complete backup. It is gitignored — local data is never committed.
- **`pnpm release`** (`scripts/release.mjs`) packages a portable zip into
  `release/pingledger-<version>.zip` (gitignored) containing the source,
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

## Status

Step 4 of the plan: interrupt event schema (`packages/core/src/schema.ts`), the
append-only JSONL log store (`packages/core/src/log.ts`) with injected Clock and a
`LogStorage` port (in-memory implementation included; corrupt-line recovery on replay),
the optional disposable SQLite index (`packages/core/src/sqlite.ts`) that rebuilds
purely from the JSONL log, and the capture adapters (`packages/core/src/capture.ts`):
`DropFolderInboxAdapter` (via an `InboxPort`), `StdinJsonlAdapter` (via a `LineSource`
port), `QuickCaptureAdapter`, and a deterministic `FakeCaptureAdapter` — all behind one
`CaptureAdapter` interface with `start/stop/poll` semantics, lenient `source` defaulting,
and per-adapter error collection for bad lines. The core stays node-free; hosts wire the
real filesystem and stdin through the ports.

Step 5 adds normalization and stable fingerprinting (`packages/core/src/normalize.ts`):
NFKC normalize, strip URLs, unix/windows paths, UUIDs, long hex hashes, emoji and
counters, lowercase, tokenize, then fingerprint with a versioned FNV-1a 32-bit hash
(`fp1-xxxxxxxx`). "3 new mentions", "17 new mentions" and "✅ 3 new mentions" collapse
into one fingerprint; golden-file cases live in `packages/core/test/golden/normalize.golden.json`
(regenerate with `GOLDEN_UPDATE=1 pnpm vitest run packages/core/test/normalize.test.ts`).

Step 6 adds clustering and burst detection (`packages/core/src/cluster.ts`):
`clusterEvents(events, options)` groups events by (app, sender, title fingerprint,
local hour bucket) into `Cluster` cards (count, first/last ts, latest title/task,
event ids), sorted by count descending. Within each cluster, consecutive events
within `burstWindowMs` (default 5 minutes) merge into one `Burst`, so a message
storm counts as one event. `hourBuckets: "none"` merges across the whole day.
Tested over a deterministic seeded 500-event fixture (LCG, seed 42) in
`packages/core/test/cluster.test.ts`: 24 expected clusters, a 12-event storm in
one burst, and a 10-minute gap split into two bursts.

Step 7 adds the rule DSL (`packages/core/src/rules.ts`): declarative JSON rules with
matchers on app, sender, title substring, normalization fingerprint, local time window
(wraps past midnight), active task (null = no task) and minimum burst size, plus one
action — `mute | defer | batch | badge-only | allow` with optional sorted `digestAt`
hours. `validateRule`/`validateRuleFile`/`parseRuleFile` give precise error messages and
reject duplicate ids; `sortRules` orders by priority desc, then createdAt asc, then id
asc; `findMatchingRule` returns the first match in evaluation order (expired rules never
match, `expiresAt` is epoch ms); `serializeRuleFile` writes stable, priority-sorted JSON
that round-trips byte-identically. Tested in `packages/core/test/rules.test.ts` (18 tests).

Step 8 adds the backtester (`packages/core/src/backtest.ts`): `backtestRule(rule, events,
options)` replays interrupt history through a candidate rule (using the exact live
`ruleMatches` semantics, with burst sizes derived from the standard clusterer) and returns
a `BacktestReport` — matched/suppressed counts, distinct senders touched, a 0–1 `riskScore`
built from three weighted heuristics (urgent keywords like "urgent/deadline/interview",
one-off senders, first-seen senders within a configurable window), per-event risk
breakdowns, and `needsReview` when the score reaches the review threshold (default 0.5).
`allow` rules match but suppress nothing; expired rules never match. Tested in
`packages/core/test/backtest.test.ts` (13 tests).

Step 9 adds the decision engine (`packages/core/src/decide.ts`):
`decideInterrupt(event, rules, options)` finds the first matching rule (priority
order, expired rules never match) and returns a `DecisionDraft` — the action
(`allow | mute | defer | batch | badge-only`) plus a human-readable reason that
names the rule (or explains the default allow). `DecisionLogStore` is an
append-only JSONL decision log behind the same `LogStorage` port: `record`
appends `decide` entries (deterministic `d{n}` ids, Clock timestamps), `undo`
appends `undo` entries that reverse the current decision for an event —
restoring the previous decision when a later one superseded it, or reverting to
allowed-by-default. Replay maintains per-event decision stacks, recovers corrupt
lines, and exposes `currentDecision(eventId)`. Tested in
`packages/core/test/decide.test.ts` (16 tests).

Step 10 adds the CLI (`apps/cli/src/index.ts`) with the full command surface —
`record`, `task start/stop/show`, `clusters`, `propose`, `apply`, `digest`,
`missed`, `undo`, `export` — all writing to a portable `./data` folder
(`events.jsonl`, `decisions.jsonl`, `rules.json`, `task.json`, `digest-*.{md,csv}`,
`export.json`). `propose` forges a rule from a cluster card and backtests it
against history before it can be applied; `apply` refuses rules whose risk score
is above the review threshold unless `--force` is given, then records one
decision per suppressed event. `missed` runs the core feedback loop: it undoes
the suppression, re-forges the offending rule without urgent-looking titles
(`excludeTitle` matchers, priority bumped, id suffixed `-t{n}`), and reports the
threshold drift. `pnpm e2e` (`scripts/e2e.mjs`) runs the real CLI in a
fresh OS-temp sandbox and asserts the full flow: seed → cluster → propose →
apply → digest file exists with the deferred items (plus task stamping, missed
feedback, undo and export).

## "Missed it" feedback loop

`packages/core/src/feedback.ts` implements the safety valve of the rule system.
When a suppressed interrupt turns out to have been important, `markMissed`
(1) appends an entry to an append-only feedback log (`FeedbackLogStore`,
`data/feedback.jsonl` in the CLI), (2) undoes the offending decision so the
item is delivered again, (3) auto-tightens the offending rule — the rule DSL
gained an `excludeTitle` matcher (case-insensitive substring exclusions), and
tightening re-forges the rule with the urgent keywords (urgent / deadline /
interview / ...) excluded and its priority bumped by 100, up to
`MAX_TIGHTENINGS` (3) times, and (4) backtests the tightened rule against the
same history to report threshold drift (`riskAfter - riskBefore`, plus a
`stillRisky` flag when the score is still at/above the review threshold).
`thresholdDrift()` aggregates the feedback log into a drift report (per-miss
drift, mean drift, how many rules are still risky). Tested in
`packages/core/test/feedback.test.ts` (15 tests).

## Web UI

`apps/web` is a zero-framework vanilla-TS single page built with esbuild
(`pnpm --filter web build` → `apps/web/dist/{index.html,web.js}`). It renders
four views against a `LedgerApi` port:

- **Timeline** — every interrupt, newest first, with its current decision.
- **Cluster cards** — one-click *mute / defer / batch* buttons that forge a
  rule from the cluster (app + sender + fingerprint) via the API.
- **Backtest preview panel** — matched/suppressed counts, distinct senders,
  risk score vs. the review threshold, per-factor breakdown, and Apply /
  Apply-anyway buttons (the UI never hand-writes rule JSON).
- **Digest** — deferred items grouped by cluster.

Two API implementations ship: `HttpLedgerApi` (fetch against the local HTTP
server) and `MemoryLedgerApi` (deterministic demo data, used by tests).

## HTTP API (local server)

`apps/web/src/server.ts` is a ~100-line node:http shell around a pure
`LedgerService` (no node:* imports in the routing logic), serving the UI and a
same-origin JSON API on `127.0.0.1:4310` by default:

- `GET /events`, `GET /decisions`, `GET /rules`, `GET /clusters`, `GET /digest`
- `POST /events` (record one interrupt), `POST /propose` (forge a backtested
  candidate rule from a cluster), `POST /backtest`, `POST /apply` (refuses
  high-risk rules unless `force`), `POST /undo`, `POST /digest`

All state lives in the same portable `./data` folder as the CLI
(`events.jsonl`, `decisions.jsonl`, `rules.json`), so the server and CLI share
one ledger. Run it from the repo root:

```
node --experimental-transform-types --import '<ts-resolve loader>' apps/web/src/server.ts
```

or build first and serve `apps/web/dist` with any static server. Tests:
`pnpm vitest run apps/web/test/api.test.ts` drives the real server with fetch
against in-memory log stores.

## Browser extension (MV3)

`apps/ext` is a skeleton MV3 extension that feeds the same core ledger:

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

See SENTRY-PLAN.md for the full roadmap.