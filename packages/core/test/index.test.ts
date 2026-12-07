import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  FixedClock,
  JsonlLogStore,
  MemoryLogStorage,
  SqliteIndex,
  type InterruptEvent,
  type SqliteDb,
} from "@pingledger/core";
import { openSqliteDb } from "../../../apps/cli/src/sqlite.js";

const T0 = 1_700_000_000_000;

/**
 * In-memory SqliteDb fake: enough SQL for the index's fixed statements.
 * Proves the port is host-agnostic (no node:sqlite required).
 */
class FakeSqliteDb implements SqliteDb {
  readonly rows: Array<Record<string, unknown>> = [];

  exec(sql: string): void {
    if (/DELETE FROM events/i.test(sql)) this.rows.length = 0;
    // CREATE TABLE / CREATE INDEX are no-ops for the fake.
  }

  prepare(sql: string): { run: (...p: unknown[]) => void; get: (...p: unknown[]) => unknown; all: (...p: unknown[]) => unknown[] } {
    if (/INSERT INTO events/i.test(sql)) {
      return {
        run: (...p: unknown[]) => {
          this.rows.push({
            id: p[0], ts: p[1], app: p[2], sender: p[3], title: p[4], bodyHash: p[5], task: p[6], source: p[7],
          });
        },
        get: () => undefined,
        all: () => [],
      };
    }
    if (/SELECT COUNT\(\*\)/i.test(sql)) {
      return {
        run: () => {},
        get: (...p: unknown[]) => ({ n: this.matching(sql, p).length }),
        all: () => [],
      };
    }
    if (/SELECT .* FROM events/i.test(sql)) {
      return {
        run: () => {},
        get: () => undefined,
        all: (...p: unknown[]) => this.matching(sql, p),
      };
    }
    throw new Error(`fake db cannot handle: ${sql}`);
  }

  /**
   * Apply the index's fixed filter-clause order (app, sender, task, source,
   * from, to) by counting the `?` placeholders in the prepared SQL.
   */
  private matching(sql: string, params: unknown[]): Array<Record<string, unknown>> {
    const placeholders = (sql.match(/\?/g) ?? []).length;
    const [app, sender, task, source, from, to] = params.slice(0, placeholders) as [
      string | undefined,
      string | undefined,
      string | undefined,
      string | undefined,
      number | undefined,
      number | undefined,
    ];
    let rows = this.rows;
    if (placeholders >= 1 && app !== undefined) rows = rows.filter((r) => r["app"] === app);
    if (placeholders >= 2 && sender !== undefined) rows = rows.filter((r) => r["sender"] === sender);
    if (placeholders >= 3 && task !== undefined) rows = rows.filter((r) => r["task"] === task);
    if (placeholders >= 4 && source !== undefined) rows = rows.filter((r) => r["source"] === source);
    if (placeholders >= 5 && from !== undefined) rows = rows.filter((r) => Number(r["ts"]) >= from);
    if (placeholders >= 6 && to !== undefined) rows = rows.filter((r) => Number(r["ts"]) <= to);
    return rows;
  }

  close(): void {}
}

function sample(overrides: Partial<{ app: string; sender: string; title: string; task: string | null; source: string }> = {}) {
  return {
    app: "Slack",
    sender: "#general",
    title: "3 new mentions",
    bodyHash: "a".repeat(64),
    task: null,
    source: "cli",
    ...overrides,
  };
}

/** Seed a log with a deterministic spread of events. */
function seedLog(): { store: JsonlLogStore; events: InterruptEvent[] } {
  const clock = new FixedClock(T0);
  const store = new JsonlLogStore(new MemoryLogStorage(), clock);
  const events: InterruptEvent[] = [];
  const specs = [
    { app: "Slack", sender: "#general", title: "3 new mentions", task: null, source: "cli" },
    { app: "Slack", sender: "#general", title: "17 new mentions", task: "write Q3 report", source: "cli" },
    { app: "Mail", sender: "boss@corp", title: "Re: budget", task: "write Q3 report", source: "stdin" },
    { app: "Calendar", sender: "Meet", title: "Standup in 5 min", task: null, source: "dropbox" },
    { app: "Slack", sender: "#random", title: "party time", task: "write Q3 report", source: "cli" },
    { app: "Mail", sender: "boss@corp", title: "URGENT: deadline", task: null, source: "stdin" },
  ];
  for (const s of specs) {
    events.push(store.append(sample(s)));
    clock.advance(60_000);
  }
  return { store, events };
}

describe("SqliteIndex over node:sqlite (real database file)", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    dirs.length = 0;
  });

  it("rebuilds purely from the log and index queries equal log replay", () => {
    const dir = mkdtempSync(join(tmpdir(), "pingledger-index-"));
    dirs.push(dir);
    const dbPath = join(dir, "index.sqlite");

    const { store, events } = seedLog();
    const db = openSqliteDb(dbPath);
    const index = new SqliteIndex(db);

    const indexed = index.rebuild(store.replay());
    expect(indexed).toBe(events.length);
    expect(index.count()).toBe(events.length);

    // Full query equals full replay.
    expect(index.query()).toEqual(events);

    // Filtered queries equal replay filtered the same way.
    const replay = store.replay().events;
    const byApp = (app: string) => replay.filter((e) => e.app === app);
    const byTask = (task: string | null) => replay.filter((e) => e.task === task);
    const bySender = (sender: string) => replay.filter((e) => e.sender === sender);
    const inWindow = replay.filter((e) => e.ts >= T0 + 120_000 && e.ts <= T0 + 240_000);

    expect(index.query({ app: "Slack" })).toEqual(byApp("Slack"));
    expect(index.query({ sender: "boss@corp" })).toEqual(bySender("boss@corp"));
    expect(index.query({ task: "write Q3 report" })).toEqual(byTask("write Q3 report"));
    expect(index.query({ task: null })).toEqual(byTask(null));
    expect(index.query({ source: "stdin" })).toEqual(replay.filter((e) => e.source === "stdin"));
    expect(index.query({ from: T0 + 120_000, to: T0 + 240_000 })).toEqual(inWindow);
    expect(index.query({ app: "Slack", task: null })).toEqual(
      replay.filter((e) => e.app === "Slack" && e.task === null),
    );
    expect(index.count({ app: "Slack" })).toBe(byApp("Slack").length);

    // Limit returns the first n in ts order.
    expect(index.query({ limit: 2 })).toEqual(events.slice(0, 2));

    index.close();
  });

  it("is disposable: deleting the file and rebuilding yields identical results", () => {
    const dir = mkdtempSync(join(tmpdir(), "pingledger-index-"));
    dirs.push(dir);
    const dbPath = join(dir, "index.sqlite");

    const { store } = seedLog();
    const expected = store.replay().events;

    const db1 = openSqliteDb(dbPath);
    const index1 = new SqliteIndex(db1);
    index1.rebuild(store.replay());
    index1.close();

    // Simulate losing the disposable index.
    rmSync(dbPath, { force: true });

    const db2 = openSqliteDb(dbPath);
    const index2 = new SqliteIndex(db2);
    index2.rebuild(store.replay());
    expect(index2.query()).toEqual(expected);
    index2.close();
  });

  it("rebuild replaces stale rows instead of duplicating them", () => {
    const dir = mkdtempSync(join(tmpdir(), "pingledger-index-"));
    dirs.push(dir);
    const dbPath = join(dir, "index.sqlite");

    const clock = new FixedClock(T0);
    const storage = new MemoryLogStorage();
    const store = new JsonlLogStore(storage, clock);
    store.append(sample({ title: "one" }));
    store.append(sample({ title: "two" }));

    const db = openSqliteDb(dbPath);
    const index = new SqliteIndex(db);
    index.rebuild(store.replay());
    expect(index.count()).toBe(2);

    // Log grows; a second rebuild must not duplicate the first two rows.
    clock.advance(1000);
    store.append(sample({ title: "three" }));
    index.rebuild(store.replay());
    expect(index.count()).toBe(3);
    expect(index.query().map((e) => e.title)).toEqual(["one", "two", "three"]);
    index.close();
  });

  it("ignores corrupt log lines during rebuild", () => {
    const dir = mkdtempSync(join(tmpdir(), "pingledger-index-"));
    dirs.push(dir);
    const dbPath = join(dir, "index.sqlite");

    const clock = new FixedClock(T0);
    const storage = new MemoryLogStorage();
    const store = new JsonlLogStore(storage, clock);
    store.append(sample({ title: "good" }));
    storage.append('{"torn\n');
    store.append(sample({ title: "also good" }));

    const db = openSqliteDb(dbPath);
    const index = new SqliteIndex(db);
    const replay = store.replay();
    expect(replay.corrupt).toHaveLength(1);
    expect(index.rebuild(replay)).toBe(2);
    expect(index.query().map((e) => e.title)).toEqual(["good", "also good"]);
    index.close();
  });
});

describe("SqliteIndex over an injected fake db (no node:sqlite)", () => {
  it("the core port is host-agnostic: a plain object satisfies SqliteDb", () => {
    const { store, events } = seedLog();
    const fake = new FakeSqliteDb();
    const index = new SqliteIndex(fake);
    expect(index.rebuild(store.replay())).toBe(events.length);
    expect(fake.rows).toHaveLength(events.length);
    expect(fake.rows[0]?.["id"]).toBe(events[0]?.id);
    expect(fake.rows[0]?.["task"]).toBeNull();
  });
});