/**
 * node:sqlite host adapter for the core's SqliteIndex port.
 *
 * The core stays node-free; this thin wrapper is the only place that touches
 * `node:sqlite`. The database file is disposable: delete it and rebuild from
 * the JSONL log at any time.
 */
import { DatabaseSync } from "node:sqlite";
import type { SqliteDb, SqliteStatement } from "@pingledger/core";

/** Wrap node:sqlite's DatabaseSync into the core's SqliteDb port. */
export function openSqliteDb(path: string): SqliteDb {
  const db = new DatabaseSync(path);
  return {
    exec(sql: string): void {
      db.exec(sql);
    },
    prepare(sql: string) {
      const stmt = db.prepare(sql);
      const statement: SqliteStatement = {
        run: (...params: unknown[]) => stmt.run(...(params as never[])),
        get: (...params: unknown[]) => stmt.get(...(params as never[])),
        all: (...params: unknown[]) => stmt.all(...(params as never[])),
      };
      return statement;
    },
    close(): void {
      db.close();
    },
  };
}