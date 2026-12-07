/**
 * Capture adapter tests: drop-folder inbox, stdin JSONL pipe, quick-capture,
 * and the deterministic fake — all behind the one CaptureAdapter interface,
 * all wired to the real JsonlLogStore with a FixedClock.
 */

import { afterEach, describe, expect, it } from "vitest";
import {
  DropFolderInboxAdapter,
  FakeCaptureAdapter,
  FixedClock,
  JsonlLogStore,
  MemoryLogStorage,
  QuickCaptureAdapter,
  StdinJsonlAdapter,
  parseCapturedLine,
  pipeAdapterToStore,
  type CaptureAdapter,
  type InboxPort,
  type LineSource,
  type NewInterruptEvent,
} from "../src/index.js";

function makeEvent(overrides: Partial<NewInterruptEvent> = {}): NewInterruptEvent {
  return {
    app: "Slack",
    sender: "#general",
    title: "3 new mentions",
    bodyHash: "a".repeat(64),
    task: null,
    source: "test",
    ...overrides,
  };
}

/** In-memory InboxPort: files live in a Map, consume() deletes them. */
class MemoryInboxPort implements InboxPort {
  readonly files = new Map<string, string>();
  readonly consumed: string[] = [];

  add(name: string, text: string): void {
    this.files.set(name, text);
  }
  list(): string[] {
    return [...this.files.keys()];
  }
  read(name: string): string {
    return this.files.get(name) ?? "";
  }
  consume(name: string): void {
    this.consumed.push(name);
    this.files.delete(name);
  }
}

/** In-memory LineSource: a queue of lines, null at EOF. */
class MemoryLineSource implements LineSource {
  private readonly lines: string[];
  private cursor = 0;
  constructor(lines: string[]) {
    this.lines = lines;
  }
  readLine(): string | null {
    return this.cursor < this.lines.length ? (this.lines[this.cursor++] as string) : null;
  }
}

function makeStore(): { store: JsonlLogStore; clock: FixedClock } {
  const clock = new FixedClock(1_700_000_000_000);
  return { store: new JsonlLogStore(new MemoryLogStorage(), clock), clock };
}

describe("parseCapturedLine", () => {
  it("defaults a missing source to the adapter name", () => {
    const result = parseCapturedLine(
      JSON.stringify({
        app: "Mail",
        sender: "boss@x.io",
        title: "Re:",
        bodyHash: "b".repeat(64),
        task: null,
      }),
      "stdin",
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.event.source).toBe("stdin");
  });

  it("rejects non-JSON and schema-invalid lines with precise reasons", () => {
    expect(parseCapturedLine("not json", "cli")).toEqual({
      ok: false,
      reason: "not valid JSON",
    });
    expect(parseCapturedLine(JSON.stringify({ app: "Mail" }), "cli").ok).toBe(false);
  });
});

describe("DropFolderInboxAdapter", () => {
  it("emits one event per valid line and consumes every file", () => {
    const port = new MemoryInboxPort();
    port.add(
      "a.jsonl",
      JSON.stringify(makeEvent({ source: "dropbox" })) +
        "\n" +
        JSON.stringify(makeEvent({ sender: "#random", source: "dropbox" })) +
        "\n",
    );
    port.add("b.jsonl", JSON.stringify(makeEvent({ app: "Mail", sender: "ops", source: "dropbox" })));

    const { store } = makeStore();
    const adapter = new DropFolderInboxAdapter(port);
    pipeAdapterToStore(adapter, store);
    adapter.poll();

    expect(store.count()).toBe(3);
    expect(store.replay().events.map((e) => e.sender)).toEqual(["#general", "#random", "ops"]);
    expect(port.consumed).toEqual(["a.jsonl", "b.jsonl"]);
    expect(adapter.lastErrors).toHaveLength(0);
  });

  it("collects bad lines as errors but still consumes the file", () => {
    const port = new MemoryInboxPort();
    port.add("bad.jsonl", "{oops\n" + JSON.stringify(makeEvent({ source: "dropbox" })));

    const { store } = makeStore();
    const adapter = new DropFolderInboxAdapter(port);
    pipeAdapterToStore(adapter, store);
    adapter.poll();

    expect(store.count()).toBe(1);
    expect(adapter.lastErrors).toHaveLength(1);
    expect(adapter.lastErrors[0]?.origin).toBe("bad.jsonl");
    expect(port.consumed).toEqual(["bad.jsonl"]);
  });

  it("drops events emitted after stop()", () => {
    const port = new MemoryInboxPort();
    port.add("a.jsonl", JSON.stringify(makeEvent({ source: "dropbox" })));
    const { store } = makeStore();
    const adapter = new DropFolderInboxAdapter(port);
    pipeAdapterToStore(adapter, store);
    adapter.stop();
    adapter.poll();
    expect(store.count()).toBe(0);
    // File is still consumed even when stopped: it was read, just not emitted.
    expect(port.consumed).toEqual(["a.jsonl"]);
  });
});

describe("StdinJsonlAdapter", () => {
  it("drains the pipe until EOF, skipping blank lines", () => {
    const source = new MemoryLineSource([
      JSON.stringify(makeEvent({ source: "stdin" })),
      "",
      JSON.stringify(makeEvent({ sender: "ci-bot", source: "stdin" })),
    ]);
    const { store } = makeStore();
    const adapter = new StdinJsonlAdapter(source);
    pipeAdapterToStore(adapter, store);
    adapter.poll();

    expect(store.count()).toBe(2);
    expect(store.replay().events.map((e) => e.sender)).toEqual(["#general", "ci-bot"]);
    expect(adapter.lastErrors).toHaveLength(0);
  });

  it("records invalid lines as errors without stopping the drain", () => {
    const source = new MemoryLineSource(["{bad", JSON.stringify(makeEvent({ source: "stdin" }))]);
    const { store } = makeStore();
    const adapter = new StdinJsonlAdapter(source);
    pipeAdapterToStore(adapter, store);
    adapter.poll();

    expect(store.count()).toBe(1);
    expect(adapter.lastErrors).toHaveLength(1);
    expect(adapter.lastErrors[0]?.origin).toBe("stdin");
  });
});

describe("QuickCaptureAdapter", () => {
  it("captures synchronously and stamps through the store", () => {
    const { store, clock } = makeStore();
    const adapter = new QuickCaptureAdapter();
    pipeAdapterToStore(adapter, store);

    const emitted = adapter.capture(makeEvent({ source: "cli", task: "write Q3 report" }));
    expect(emitted.source).toBe("cli");
    expect(store.count()).toBe(1);
    const [event] = store.replay().events;
    expect(event?.ts).toBe(clock.now());
    expect(event?.task).toBe("write Q3 report");
  });

  it("throws on invalid input", () => {
    const adapter = new QuickCaptureAdapter();
    adapter.start(() => {});
    expect(() => adapter.capture({ app: "" })).toThrow(/app/);
  });
});

describe("FakeCaptureAdapter", () => {
  it("emits a scripted list deterministically, one event per poll", () => {
    const script = [
      makeEvent({ source: "fake" }),
      makeEvent({ sender: "#design", source: "fake" }),
      makeEvent({ app: "Calendar", sender: "standup", source: "fake" }),
    ];
    const { store } = makeStore();
    const adapter = new FakeCaptureAdapter(script);
    pipeAdapterToStore(adapter, store);

    expect(adapter.remaining()).toBe(3);
    adapter.poll();
    adapter.poll();
    expect(store.count()).toBe(2);
    adapter.pollAll();
    expect(store.count()).toBe(3);
    expect(adapter.remaining()).toBe(0);
    // Exhausted script: further polls are no-ops.
    adapter.poll();
    expect(store.count()).toBe(3);
  });

  it("is deterministic across two identical runs", () => {
    const script = [makeEvent({ source: "fake" }), makeEvent({ sender: "x", source: "fake" })];
    const runs = [0, 1].map(() => {
      const { store } = makeStore();
      const adapter = new FakeCaptureAdapter(script);
      pipeAdapterToStore(adapter, store);
      adapter.pollAll();
      return store.replay().events.map((e) => `${e.id}:${e.ts}:${e.sender}`);
    });
    expect(runs[0]).toEqual(runs[1]);
  });
});

describe("CaptureAdapter interface", () => {
  it("all adapters satisfy the same interface and share start/stop semantics", () => {
    const adapters: CaptureAdapter[] = [
      new DropFolderInboxAdapter(new MemoryInboxPort()),
      new StdinJsonlAdapter(new MemoryLineSource([])),
      new QuickCaptureAdapter(),
      new FakeCaptureAdapter([]),
    ];
    for (const adapter of adapters) {
      expect(typeof adapter.name).toBe("string");
      expect(adapter.running).toBe(false);
      adapter.start(() => {});
      expect(adapter.running).toBe(true);
      adapter.stop();
      expect(adapter.running).toBe(false);
    }
  });
});