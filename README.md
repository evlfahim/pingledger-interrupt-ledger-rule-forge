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
pnpm build       # bundle web, ext and core with esbuild
pnpm typecheck   # tsc --noEmit across all packages
```

## Status

Step 1 of the plan: workspace scaffolded with core smoke test. See SENTRY-PLAN.md for the
full roadmap.