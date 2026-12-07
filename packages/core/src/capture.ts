/**
 * Capture adapters — one interface, many sources.
 *
 * Every adapter produces `NewInterruptEvent`s and hands them to a sink via
 * `start(onEvent)`. Hosts own the real-world wiring (node:fs for the drop
 * folder, process.stdin for the pipe) and inject it through ports defined
 * here; the core never imports node:* or touches a real filesystem.
 *
 * Adapters are pull-based (`poll()`): the host decides when to check for new
 * input (a timer, a stdin 'data' event, a CLI invocation), which keeps the
 * core deterministic and testable.
 */

import { validateNewInterruptEvent, type NewInterruptEvent } from "./schema.js";

/** The one interface every capture adapter implements. */
export interface CaptureAdapter {
  /** Adapter name, also used as the default `source` field of events. */
  readonly name: string;
  /** Begin capturing; every captured event is passed to `onEvent`. */
  start(onEvent: (event: NewInterruptEvent) => void): void;
  /** Stop capturing. Events emitted after stop() are dropped. */
  stop(): void;
  /** True while the adapter is running. */
  readonly running: boolean;
}

/** A line that failed to parse during capture, with context. */
export interface CaptureError {
  /** Where the bad input came from (file name, "stdin", ...). */
  origin: string;
  /** The raw text that failed. */
  raw: string;
  /** Human-readable reason it was rejected. */
  reason: string;
}

/** Shared adapter plumbing: start/stop state and the event sink. */
export abstract class BaseAdapter implements CaptureAdapter {
  readonly name: string;
  private sink: ((event: NewInterruptEvent) => void) | null = null;

  constructor(name: string) {
    this.name = name;
  }

  start(onEvent: (event: NewInterruptEvent) => void): void {
    this.sink = onEvent;
    this.onStart();
  }

  stop(): void {
    this.sink = null;
    this.onStop();
  }

  /** True while the adapter is running. */
  get running(): boolean {
    return this.sink !== null;
  }

  /** Emit one event if running; returns false when stopped (event dropped). */
  protected emit(event: NewInterruptEvent): boolean {
    if (this.sink === null) return false;
    this.sink(event);
    return true;
  }

  /** Hook for subclasses; called on start(). */
  protected onStart(): void {}
  /** Hook for subclasses; called on stop(). */
  protected onStop(): void {}
}

/**
 * Parse one raw JSONL line into a NewInterruptEvent.
 *
 * Lenient about `source`: when the line omits it (or sets it empty), the
 * adapter's own name is used, so scripts can pipe minimal JSON without
 * knowing which adapter will consume it. All other fields are strict.
 */
export function parseCapturedLine(
  raw: string,
  defaultSource: string,
): { ok: true; event: NewInterruptEvent } | { ok: false; reason: string } {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "not valid JSON" };
  }
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const v = value as Record<string, unknown>;
    if (typeof v["source"] !== "string" || v["source"] === "") {
      value = { ...(v as object), source: defaultSource };
    }
  }
  try {
    return { ok: true, event: validateNewInterruptEvent(value) };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Drop-folder inbox watcher.
 *
 * The host drops JSONL files into a watched folder (one event per line, or a
 * single event per file). The adapter polls the folder through the injected
 * `InboxPort`, emits one event per valid line, collects bad lines as errors,
 * then asks the port to `consume` the file (move it to a processed/ subfolder)
 * so it is never read twice.
 */
export interface InboxPort {
  /** Names of pending (unprocessed) files, in any order. */
  list(): string[];
  /** Full text content of one pending file. */
  read(name: string): string;
  /** Mark a file processed (host moves it aside); must be idempotent-safe. */
  consume(name: string): void;
}

export class DropFolderInboxAdapter extends BaseAdapter {
  private readonly port: InboxPort;
  private readonly errors: CaptureError[] = [];

  constructor(port: InboxPort, name = "dropbox") {
    super(name);
    this.port = port;
  }

  /** Errors collected by the most recent poll() calls (not cleared on poll). */
  get lastErrors(): readonly CaptureError[] {
    return this.errors;
  }

  /** Check the inbox once: emit every valid line, consume every file. */
  poll(): void {
    this.errors.length = 0;
    for (const name of this.port.list()) {
      const text = this.port.read(name);
      for (const raw of text.split("\n")) {
        if (raw.trim() === "") continue;
        const result = parseCapturedLine(raw, this.name);
        if (result.ok) {
          this.emit(result.event);
        } else {
          this.errors.push({ origin: name, raw, reason: result.reason });
        }
      }
      this.port.consume(name);
    }
  }
}

/**
 * Stdin JSONL pipe adapter.
 *
 * The host wires process.stdin (or any readable stream) to a `LineSource`
 * port; the adapter pulls lines until EOF, parses each as one event, and
 * collects bad lines as errors. Scripts, Keyboard Maestro and Hammerspoon
 * can then pipe `echo '{"app":...}' | ledger capture`.
 */
export interface LineSource {
  /** Return the next line (without newline), or null at EOF. */
  readLine(): string | null;
}

export class StdinJsonlAdapter extends BaseAdapter {
  private readonly source: LineSource;
  private readonly errors: CaptureError[] = [];

  constructor(source: LineSource, name = "stdin") {
    super(name);
    this.source = source;
  }

  /** Errors collected from the most recent poll() call. */
  get lastErrors(): readonly CaptureError[] {
    return this.errors;
  }

  /** Drain the pipe once: emit every valid line until EOF. */
  poll(): void {
    this.errors.length = 0;
    for (;;) {
      const line = this.source.readLine();
      if (line === null) break;
      if (line.trim() === "") continue;
      const result = parseCapturedLine(line, this.name);
      if (result.ok) {
        this.emit(result.event);
      } else {
        this.errors.push({ origin: this.name, raw: line, reason: result.reason });
      }
    }
  }
}

/**
 * Manual quick-capture adapter.
 *
 * The host (the CLI's `record` command, a UI button) calls `capture()`
 * directly with a fully-formed input; the event is emitted synchronously.
 */
export class QuickCaptureAdapter extends BaseAdapter {
  constructor(name = "cli") {
    super(name);
  }

  /** Capture one event immediately; throws on invalid input. */
  capture(input: unknown): NewInterruptEvent {
    const event = validateNewInterruptEvent(input);
    this.emit(event);
    return event;
  }
}

/**
 * Deterministic fake adapter for tests.
 *
 * Emits a scripted list of events, one per poll(), in order. Once the script
 * is exhausted, poll() is a no-op — no randomness, no timers, no I/O.
 */
export class FakeCaptureAdapter extends BaseAdapter {
  private readonly script: NewInterruptEvent[];
  private cursor = 0;

  constructor(script: NewInterruptEvent[], name = "fake") {
    super(name);
    this.script = script;
  }

  /** How many scripted events remain unemitted. */
  remaining(): number {
    return this.script.length - this.cursor;
  }

  /** Emit the next scripted event, if any. */
  poll(): void {
    if (this.cursor >= this.script.length) return;
    const event = this.script[this.cursor] as NewInterruptEvent;
    this.cursor += 1;
    this.emit(event);
  }

  /** Emit every remaining scripted event at once. */
  pollAll(): void {
    while (this.cursor < this.script.length) {
      this.poll();
    }
  }
}

/**
 * Wire any adapter to a log store: every captured event is appended.
 * Returns the sink so hosts can also observe events themselves.
 */
export function pipeAdapterToStore(
  adapter: CaptureAdapter,
  store: { append(input: NewInterruptEvent): unknown },
): (event: NewInterruptEvent) => void {
  const sink = (event: NewInterruptEvent): void => {
    store.append(event);
  };
  adapter.start(sink);
  return sink;
}