import { afterEach, describe, expect, it } from "vitest";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  FixedClock,
  JsonlLogStore,
  MemoryLogStorage,
  SCHEMA_VERSION,
  decodeLine,
  encodeEvent,
  validateInterruptEvent,
  validateNewInterruptEvent,
  type InterruptEvent,
  type LogStorage,
  type NewInterruptEvent,
} from "@pingledger/core";

const T0 = 1_700_000_000_000; // fixed epoch-ms anchor

function sample(overrides: Partial<NewInterruptEvent> = {}): NewInterruptEvent {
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

/** A LogStorage backed by a real file in the OS temp folder. */
class FileLogStorage implements LogStorage {
  private readonly path: string;
  constructor(path: string) {
    this.path = path;
  }
  read(): string {
    try {
      return readFileSync(this.path, "utf8");
    } catch {
      return "";
    }
  }
  append(text: string): void {
    appendFileSync(this.path, text, "utf8");
  }
}

describe("interrupt event schema", () => {
  it("accepts a valid event and rejects bad fields with precise reasons", () => {
    const ok = validateNewInterruptEvent(sample());
    expect(ok.app).toBe("Slack");
    expect(ok.task).toBeNull();

    expect(() => validateNewInterruptEvent({ ...sample(), app: "" })).toThrow(
      /app.*non-empty string/,
    );
    expect(() => validateNewInterruptEvent({ ...sample(), task: 42 })).toThrow(
      /task.*string or null/,
    );
    expect(() => validateNewInterruptEvent(null)).toThrow(/JSON object/);

    const stamped: InterruptEvent = { ...ok, id: "e1", schema: SCHEMA_VERSION, ts: T0 };
    expect(validateInterruptEvent(stamped).id).toBe("e1");
    expect(() => validateInterruptEvent({ ...stamped, schema: 99 })).toThrow(/schema/);
    expect(() => validateInterruptEvent({ ...stamped, ts: -1 })).toThrow(/ts/);
  });
});

describe("JSONL serialization", () => {
  it("round-trips an event through encode/decode with stable key order", () => {
    const event: InterruptEvent = {
      ...sample(),
      id: "e1",
      schema: SCHEMA_VERSION,
      ts: T0,
    };
    const line = encodeEvent(event);
    expect(line.startsWith('{"id":"e1"')).toBe(true);
    expect(decodeLine(line)).toEqual(event);
    expect(() => decodeLine("{not json")).toThrow(/not valid JSON/);
  });
});

describe("JsonlLogStore with injected Clock", () => {
  it("appends stamped events using the clock and replays them in order", () => {
    const clock = new FixedClock(T0);
    const store = new JsonlLogStore(new MemoryLogStorage(), clock);

    const first = store.append(sample());
    clock.advance(60_000);
    const second = store.append(sample({ title: "17 new mentions" }));

    expect(first.id).toBe("e1");
    expect(first.ts).toBe(T0);
    expect(second.id).toBe("e2");
    expect(second.ts).toBe(T0 + 60_000);

    const { events, corrupt } = store.replay();
    expect(corrupt).toEqual([]);
    expect(events).toEqual([first, second]);
    expect(store.count()).toBe(2);
  });

  it("tail returns the last n valid events, oldest first", () => {
    const clock = new FixedClock(T0);
    const store = new JsonlLogStore(new MemoryLogStorage(), clock);
    for (let i = 0; i < 5; i++) {
      store.append(sample({ title: `msg ${i}` }));
      clock.advance(1000);
    }
    expect(store.tail(2).map((e) => e.title)).toEqual(["msg 3", "msg 4"]);
    expect(store.tail(0)).toEqual([]);
    expect(store.tail(99)).toHaveLength(5);
  });

  it("recovers corrupt lines instead of failing the whole replay", () => {
    const clock = new FixedClock(T0);
    const storage = new MemoryLogStorage();
    const store = new JsonlLogStore(storage, clock);

    store.append(sample({ title: "good one" }));
    // Simulate a torn write / hand edit between valid lines.
    storage.append('{"id":"e2","schema":1,"ts":');
    storage.append("\n");
    storage.append("   \n");
    store.append(sample({ title: "good two" }));

    const { events, corrupt } = store.replay();
    expect(events.map((e) => e.title)).toEqual(["good one", "good two"]);
    expect(corrupt).toHaveLength(2);
    expect(corrupt[0]?.line).toBe(2);
    expect(corrupt[0]?.reason).toMatch(/not valid JSON/);
    expect(corrupt[1]?.line).toBe(3);
    expect(corrupt[1]?.reason).toMatch(/empty line/);

    // Appending after recovery keeps ids monotonic (ids count physical lines,
    // so corrupt lines still consume an id) and the log valid.
    const next = store.append(sample({ title: "after recovery" }));
    expect(next.id).toBe("e5");
    expect(store.replay().events).toHaveLength(3);
  });

  it("writes one JSON object per line to the underlying storage", () => {
    const clock = new FixedClock(T0);
    const storage = new MemoryLogStorage();
    const store = new JsonlLogStore(storage, clock);
    store.append(sample());
    store.append(sample({ app: "Mail", sender: "boss@corp" }));

    const lines = storage.read().split("\n").filter((l) => l !== "");
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(() => decodeLine(line)).not.toThrow();
    }
  });
});

describe("JsonlLogStore over a real temp-folder file", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    dirs.length = 0;
  });

  it("persists across store instances and survives a corrupt line", () => {
    const dir = mkdtempSync(join(tmpdir(), "pingledger-log-"));
    dirs.push(dir);
    const path = join(dir, "interrupts.jsonl");

    const clock = new FixedClock(T0);
    const store1 = new JsonlLogStore(new FileLogStorage(path), clock);
    store1.append(sample({ title: "first" }));
    clock.advance(5000);
    store1.append(sample({ title: "second" }));

    // A new store instance reading the same file sees the same history.
    const store2 = new JsonlLogStore(new FileLogStorage(path), new FixedClock(T0 + 9999));
    expect(store2.replay().events.map((e) => e.title)).toEqual(["first", "second"]);

    // Corrupt the file mid-way; replay still yields the valid events.
    writeFileSync(path, readFileSync(path, "utf8") + '{"broken\n', "utf8");
    const { events, corrupt } = store2.replay();
    expect(events).toHaveLength(2);
    expect(corrupt).toHaveLength(1);
    expect(corrupt[0]?.line).toBe(3);
  });
});