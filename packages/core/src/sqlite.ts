/**
 * Disposable SQLite index over the append-only JSONL log.
 *
 * The index is a pure projection: it is rebuilt from scratch by replaying the
 * log, so deleting the database file can never lose data. The core stays
 * node-free by taking the database behind an injected `SqliteDb` port; the
 * node host adapter lives in apps/cli (`node:sqlite`).
 */

import type { InterruptEvent } from "./schema.js";
import type { ReplayResult } from "./log.js";

/**
 * Minimal synchronous SQL port the index needs. `node:sqlite`'s DatabaseSync
 * satisfies this shape structurally; hosts may also provide an in-memory fake.
 */
export interface SqliteDb {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

/** Minimal prepared-statement port. */
export interface SqliteStatement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

/** A filter over indexed events; all provided fields must match exactly. */
export interface IndexQuery {
  /** Exact app name match. */
  app?: string;
  /** Exact sender match. */
  sender?: string;
  /** Exact active-task match; `null` matches events with no task. */
  task?: string | null;
  /** Exact capture-source match. */
  source?: string;
  /** Inclusive lower bound on ts. */
  from?: number;
  /** Inclusive upper bound on ts. */
  to?: number;
  /** Maximum number of rows to return (0 or negative means no limit). */
  limit?: number;
}

/** The disposable index database, keyed by event id. */
export class SqliteIndex {
  private readonly db: SqliteDb;

  constructor(db: SqliteDb) {
    this.db = db;
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS events (
         id TEXT PRIMARY KEY,
         ts INTEGER NOT NULL,
         app TEXT NOT NULL,
         sender TEXT NOT NULL,
         title TEXT NOT NULL,
         bodyHash TEXT NOT NULL,
         task TEXT,
         source TEXT NOT NULL
       )`,
    );
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS events_ts ON events (ts);
       CREATE INDEX IF NOT EXISTS events_app_sender ON events (app, sender);`,
    );
  }

  /**
   * Rebuild the index purely from a log replay: wipe all rows, then insert
   * every valid event. Corrupt lines are ignored (the log store already
   * recovered them). Returns the number of indexed events.
   */
  rebuild(replay: ReplayResult): number {
    this.db.exec("DELETE FROM events");
    const stmt = this.db.prepare(
      `INSERT INTO events (id, ts, app, sender, title, bodyHash, task, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const e of replay.events) {
      stmt.run(e.id, e.ts, e.app, e.sender, e.title, e.bodyHash, e.task, e.source);
    }
    return replay.events.length;
  }

  /** Query indexed events (ascending ts, then id). */
  query(q: IndexQuery = {}): InterruptEvent[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (q.app !== undefined) {
      where.push("app = ?");
      params.push(q.app);
    }
    if (q.sender !== undefined) {
      where.push("sender = ?");
      params.push(q.sender);
    }
    if (q.task !== undefined) {
      if (q.task === null) {
        where.push("task IS NULL");
      } else {
        where.push("task = ?");
        params.push(q.task);
      }
    }
    if (q.source !== undefined) {
      where.push("source = ?");
      params.push(q.source);
    }
    if (q.from !== undefined) {
      where.push("ts >= ?");
      params.push(q.from);
    }
    if (q.to !== undefined) {
      where.push("ts <= ?");
      params.push(q.to);
    }
    let sql = "SELECT id, ts, app, sender, title, bodyHash, task, source FROM events";
    if (where.length > 0) {
      sql += " WHERE " + where.join(" AND ");
    }
    sql += " ORDER BY ts ASC, id ASC";
    if (q.limit !== undefined && q.limit > 0) {
      sql += ` LIMIT ${Math.floor(q.limit)}`;
    }
    return this.db.prepare(sql).all(...params).map(rowToEvent);
  }

  /** Count indexed events, optionally under the same filter as `query`. */
  count(q: IndexQuery = {}): number {
    const { limit: _limit, ...filter } = q;
    void _limit;
    const where: string[] = [];
    const params: unknown[] = [];
    appendFilterClauses(filter, where, params);
    let sql = "SELECT COUNT(*) AS n FROM events";
    if (where.length > 0) {
      sql += " WHERE " + where.join(" AND ");
    }
    const row = this.db.prepare(sql).get(...params) as { n?: number } | undefined;
    return row && typeof row.n === "number" ? row.n : 0;
  }

  /** Close the underlying database handle. */
  close(): void {
    this.db.close();
  }
}

function appendFilterClauses(q: IndexQuery, where: string[], params: unknown[]): void {
  if (q.app !== undefined) {
    where.push("app = ?");
    params.push(q.app);
  }
  if (q.sender !== undefined) {
    where.push("sender = ?");
    params.push(q.sender);
  }
  if (q.task !== undefined) {
    if (q.task === null) {
      where.push("task IS NULL");
    } else {
      where.push("task = ?");
      params.push(q.task);
    }
  }
  if (q.source !== undefined) {
    where.push("source = ?");
    params.push(q.source);
  }
  if (q.from !== undefined) {
    where.push("ts >= ?");
    params.push(q.from);
  }
  if (q.to !== undefined) {
    where.push("ts <= ?");
    params.push(q.to);
  }
}

function rowToEvent(row: unknown): InterruptEvent {
  const r = row as Record<string, unknown>;
  return {
    id: String(r["id"]),
    schema: 1,
    ts: Number(r["ts"]),
    app: String(r["app"]),
    sender: String(r["sender"]),
    title: String(r["title"]),
    bodyHash: String(r["bodyHash"]),
    task: r["task"] === null || r["task"] === undefined ? null : String(r["task"]),
    source: String(r["source"]),
  };
}