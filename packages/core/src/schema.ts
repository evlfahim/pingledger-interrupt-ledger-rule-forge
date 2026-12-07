/**
 * Interrupt event schema — the single source of truth for every capture
 * adapter (drop-folder, stdin pipe, quick-capture CLI, browser extension).
 *
 * Pure data + validation only; no node:*, no dom.
 */

/** Schema version stamped into every serialized line. */
export const SCHEMA_VERSION = 1;

/** A notification event as captured, before the log stamps id/ts. */
export interface NewInterruptEvent {
  /** Originating app name, e.g. "Slack", "Mail", "Calendar". */
  app: string;
  /** Who/what sent it: channel, address, sender name. */
  sender: string;
  /** Notification title (first line of the notification). */
  title: string;
  /** SHA256 hex of the body text; empty string when there is no body. */
  bodyHash: string;
  /** Active task at capture time, or null when no task is running. */
  task: string | null;
  /** Capture adapter that produced this event, e.g. "dropbox", "stdin", "cli". */
  source: string;
}

/** A fully-stamped interrupt event as stored in the JSONL log. */
export interface InterruptEvent extends NewInterruptEvent {
  /** Stable unique id assigned by the log at append time. */
  id: string;
  /** Schema version of the line it was serialized with. */
  schema: number;
  /** Capture timestamp in epoch milliseconds, taken from the injected Clock. */
  ts: number;
}

/** A line that failed validation, kept for corrupt-line recovery. */
export interface CorruptLine {
  /** 1-based line number in the log file. */
  line: number;
  /** The raw text that failed to parse. */
  raw: string;
  /** Human-readable reason the line was rejected. */
  reason: string;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

/**
 * Validate an unknown value as a NewInterruptEvent.
 * Throws with a precise reason on the first invalid field.
 */
export function validateNewInterruptEvent(value: unknown): NewInterruptEvent {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("event must be a JSON object");
  }
  const v = value as Record<string, unknown>;
  for (const field of ["app", "sender", "title", "bodyHash", "source"] as const) {
    if (!isNonEmptyString(v[field])) {
      throw new Error(`field "${field}" must be a non-empty string`);
    }
  }
  if (v["task"] !== null && typeof v["task"] !== "string") {
    throw new Error(`field "task" must be a string or null`);
  }
  return {
    app: v["app"] as string,
    sender: v["sender"] as string,
    title: v["title"] as string,
    bodyHash: v["bodyHash"] as string,
    task: (v["task"] as string | null) ?? null,
    source: v["source"] as string,
  };
}

/**
 * Validate an unknown value as a fully-stamped InterruptEvent.
 * Throws with a precise reason on the first invalid field.
 */
export function validateInterruptEvent(value: unknown): InterruptEvent {
  const base = validateNewInterruptEvent(value);
  const v = value as Record<string, unknown>;
  if (!isNonEmptyString(v["id"])) {
    throw new Error(`field "id" must be a non-empty string`);
  }
  if (v["schema"] !== SCHEMA_VERSION) {
    throw new Error(`field "schema" must be ${SCHEMA_VERSION}`);
  }
  if (typeof v["ts"] !== "number" || !Number.isFinite(v["ts"]) || v["ts"] < 0) {
    throw new Error(`field "ts" must be a non-negative finite number`);
  }
  return { ...base, id: v["id"] as string, schema: SCHEMA_VERSION, ts: v["ts"] as number };
}