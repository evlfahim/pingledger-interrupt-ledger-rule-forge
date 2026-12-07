/**
 * Append-only JSONL interrupt log store.
 *
 * The log is the source of truth; everything else (SQLite index, UI views)
 * is disposable and rebuildable by replaying it. The store is DOM-free and
 * node-free: file access goes through the injected LogStorage port, and all
 * timestamps come from the injected Clock.
 */

import {
  validateNewInterruptEvent,
  type CorruptLine,
  type InterruptEvent,
  type NewInterruptEvent,
} from "./schema.js";
import { encodeEvent, stampEvent, tryDecodeLine } from "./jsonl.js";
import type { Clock } from "./index.js";

/**
 * Storage port for the log file. Hosts implement this (node:fs, chrome.storage,
 * IndexedDB, ...); the core never touches a real filesystem.
 */
export interface LogStorage {
  /** Read the whole log as text. An empty string means "no log yet". */
  read(): string;
  /** Append raw text to the end of the log. Must preserve existing content. */
  append(text: string): void;
}

/** Result of a full replay of the log. */
export interface ReplayResult {
  /** Valid events in log order. */
  events: InterruptEvent[];
  /** Lines that failed to parse or validate, with 1-based line numbers. */
  corrupt: CorruptLine[];
}

/**
 * Append-only JSONL log store.
 *
 * - `append` validates the input, stamps id/ts from the Clock, and writes one
 *   line. Ids are deterministic (`e{n}` where n is the 1-based line count) so
 *   replays are reproducible without a random source.
 * - `replay` re-reads the whole log, recovering corrupt lines instead of
 *   failing: a torn write or hand-edited line never bricks the ledger.
 * - `tail` returns the last N valid events without re-stamping anything.
 */
export class JsonlLogStore {
  private readonly storage: LogStorage;
  private readonly clock: Clock;

  constructor(storage: LogStorage, clock: Clock) {
    this.storage = storage;
    this.clock = clock;
  }

  /** Append one interrupt event; returns the stamped event that was written. */
  append(input: NewInterruptEvent): InterruptEvent {
    const validated = validateNewInterruptEvent(input);
    const existing = this.replay();
    const id = `e${existing.events.length + existing.corrupt.length + 1}`;
    const event = stampEvent(validated, id, this.clock.now());
    this.storage.append(encodeEvent(event) + "\n");
    return event;
  }

  /** Replay the whole log: valid events in order plus recovered corrupt lines. */
  replay(): ReplayResult {
    const text = this.storage.read();
    const events: InterruptEvent[] = [];
    const corrupt: CorruptLine[] = [];
    const lines = text.split("\n");
    // A trailing newline produces a final empty element; that is not a line.
    if (lines.length > 0 && lines[lines.length - 1] === "") {
      lines.pop();
    }
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i] as string;
      if (raw.trim() === "") {
        corrupt.push({ line: i + 1, raw, reason: "empty line" });
        continue;
      }
      const result = tryDecodeLine(raw);
      if (result.ok) {
        events.push(result.event);
      } else {
        corrupt.push({ line: i + 1, raw, reason: result.reason });
      }
    }
    return { events, corrupt };
  }

  /** Return the last `n` valid events (oldest first). n <= 0 returns []. */
  tail(n: number): InterruptEvent[] {
    if (n <= 0) return [];
    const { events } = this.replay();
    return events.slice(-n);
  }

  /** Total number of valid events currently in the log. */
  count(): number {
    return this.replay().events.length;
  }
}

/**
 * In-memory LogStorage implementation — used by tests and by hosts that keep
 * the log in memory (the browser extension can back this with chrome.storage).
 */
export class MemoryLogStorage implements LogStorage {
  private text = "";

  read(): string {
    return this.text;
  }

  append(text: string): void {
    this.text += text;
  }
}