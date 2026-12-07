/**
 * node:sqlite host adapter for the core's SqliteIndex port.
 *
 * The core stays node-free; this thin wrapper is the only place that touches
 * `node:sqlite`. The database file is disposable: delete it and rebuild from
 * the JSONL log at any time.
 *
 * The import goes through createRequire so bundlers/test runners (Vite) never
 * try to resolve `node:sqlite` through their own pipeline — it is a Node
 * builtin and must be loaded natively.
 */
import { createRequire } from "node:module";
import type { SqliteDb, SqliteStatement } from "@pingledger/core";

type NodeSqliteStatement = {
  run: (...params: unknown[]) => unknown;
  get: (...params: unknown[]) => unknown;
  all: (...params: unknown[]) => unknown[];
};
type NodeSqliteDatabase = {
  exec: (sql: string) => void;
  prepare: (sql: string) => NodeSqliteStatement;
  close: () => void;
};

/** Wrap node:sqlite's DatabaseSync into the core's SqliteDb port. */
export function openSqliteDb(path: string): SqliteDb {
  const require = createRequire(import.meta.url);
  const { DatabaseSync } = require("node:sqlite") as {
    DatabaseSync: new (path: string) => NodeSqliteDatabase;
  };
  const db = new DatabaseSync(path);
  return {
    exec(sql: string): void {
      db.exec(sql);
    },
    prepare(sql: string) {
      const stmt = db.prepare(sql);
      const statement: SqliteStatement = {
        run: (...params: unknown[]) => stmt.run(...params),
        get: (...params: unknown[]) => stmt.get(...params),
        all: (...params: unknown[]) => stmt.all(...params),
      };
      return statement;
    },
    close(): void {
      db.close();
    },
  };
}