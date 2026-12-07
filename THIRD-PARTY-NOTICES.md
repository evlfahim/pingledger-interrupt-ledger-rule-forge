# Third-Party Notices

PingLedger is local-first: it makes **no network calls** and ships **no bundled
third-party binaries**. This file lists the runtime dependencies (all open
source, all installed from the public npm registry) and the prior art whose
habits we borrow.

## Runtime dependencies

PingLedger's runtime is Node 22+ only. The core (`packages/core`) has zero
runtime dependencies — it is pure ESM using only the JavaScript standard
library. The development toolchain (not shipped in the release zip) is:

| Package    | Version  | License  | Role                                        |
| ---------- | -------- | -------- | ------------------------------------------- |
| esbuild    | ^0.24.0  | MIT      | Bundler (web UI, extension, core ESM bundle) |
| typescript | ^5.7.0   | Apache-2.0 | Type checking (`tsc --noEmit`)             |
| vitest     | ^2.1.8   | MIT      | Test runner                                 |
| @types/node| ^22.10.0 | MIT      | Node type definitions                       |

Full license texts are available in each package's `LICENSE` file inside
`node_modules/` after `pnpm install`.

## Node.js built-ins

The CLI and the local web server use Node built-in modules only
(`node:fs`, `node:path`, `node:crypto`, `node:http`, `node:sqlite` behind an
optional adapter). No native build step is required.

## Prior art (habits borrowed, no code copied)

- **BeautyAppears/pingledger** (ICMP monitor of the same name) — we borrow its
  portability habits: portable single-folder `data/`, SQLite history, SHA256'd
  release ZIP, THIRD-PARTY-NOTICES, and an explicit schema-compatibility
  policy (`docs/compatibility.md`). No code is copied.
- **RescueTime / ActivityWatch** — studied for what their outputs *lack*
  (charts without executable rules); no code copied.

## Fonts, icons, media

None. The web UI is zero-framework vanilla TypeScript with system fonts.