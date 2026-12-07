# Compatibility & Schema-Migration Policy

PingLedger's source of truth is an **append-only JSONL event log**. Everything
else — the SQLite index, the digest exports, the web UI state — is disposable
and rebuildable from the log. This document is the migration policy for
upgrades, borrowed from the ICMP PingLedger's explicit compatibility docs.

## Versioned artifacts

| Artifact                | Version field        | Current | File(s)                          |
| ----------------------- | -------------------- | ------- | -------------------------------- |
| Interrupt event line    | `schema`             | 1       | `data/events.jsonl`              |
| Rule file               | `schema`             | 1       | `data/rules.json`                |
| Decision log line       | (versioned by shape) | —       | `data/decisions.jsonl`           |
| Feedback log line       | (versioned by shape) | —       | `data/feedback.jsonl`            |
| SQLite index            | (none — disposable)  | —       | `data/index.sqlite`              |

The version constants live in `packages/core/src/schema.ts`
(`SCHEMA_VERSION`) and `packages/core/src/rules.ts` (`RULE_SCHEMA_VERSION`).
The decision and feedback logs are append-only and carry no `schema` field;
their line shape is validated on replay (unknown/invalid lines are recovered
from, never fatal), and any future shape change follows the same
bump-and-migrate rules below.

## Policy

1. **Additive changes are free.** New optional fields on an event or rule may
   be added without bumping the schema version; readers ignore unknown fields.
2. **Breaking changes bump the version.** Removing or reinterpreting a field
   bumps `SCHEMA_VERSION` / `RULE_SCHEMA_VERSION`. A reader rejects lines whose
   `schema` field does not match the version it was compiled for — it never
   guesses.
3. **Migration is a one-way, explicit step.** A future version ships a
   `ledger migrate` command (or a documented `jq`/script recipe) that rewrites
   `data/*.jsonl` into the new schema, keeping a `.bak` copy. The old log is
   never modified in place.
4. **The SQLite index is disposable.** It is a pure projection of the JSONL
   log. Delete `data/index.sqlite` at any time; the next query rebuilds it
   from the log. Index schema changes therefore never need a migration.
5. **Corrupt lines are skipped, not fatal.** Replay of any log recovers from
   corrupt/truncated lines (they are reported, never crash the reader), so a
   partially-written line from a crash can never lock you out of your history.
6. **Downgrade is not supported.** Once a log has been migrated to a newer
   schema version, an older build will refuse to read it (per rule 2). Restore
   the `.bak` copy if you must downgrade.

## Upgrade procedure

```sh
# 1. Back up the whole data folder.
cp -r data data.bak

# 2. Run the new version. It refuses unknown schema versions with a clear
#    error and never writes to an incompatible log.

# 3. If the release notes announce a schema bump, run the documented
#    migration (e.g. `ledger migrate`), then verify:
node apps/cli/src/index.ts export   # must exit 0 and dump all events
```

## Data-folder portability

All state lives in a single `data/` folder next to wherever you run the CLI or
the web server. Copying that folder between machines is a complete backup;
there is no registry, no lock file, and no network dependency.