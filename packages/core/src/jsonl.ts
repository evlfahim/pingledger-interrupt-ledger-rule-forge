/**
 * JSONL serialization for interrupt events.
 *
 * One event per line, keys in a fixed order so the log stays human-diffable
 * and greppable. Pure functions; no node:*, no dom.
 */

import {
  SCHEMA_VERSION,
  validateInterruptEvent,
  validateNewInterruptEvent,
  type InterruptEvent,
  type NewInterruptEvent,
} from "./schema.js";

/** Fixed key order for stable, diff-friendly output. */
const KEY_ORDER = [
  "id",
  "schema",
  "ts",
  "app",
  "sender",
  "title",
  "bodyHash",
  "task",
  "source",
] as const;

/** Serialize a stamped event to exactly one JSONL line (no trailing newline). */
export function encodeEvent(event: InterruptEvent): string {
  const obj: Record<string, unknown> = {};
  for (const key of KEY_ORDER) {
    obj[key] = (event as unknown as Record<string, unknown>)[key];
  }
  return JSON.stringify(obj);
}

/** Build a stamped event from a capture input using the injected clock. */
export function stampEvent(input: NewInterruptEvent, id: string, ts: number): InterruptEvent {
  return { ...validateNewInterruptEvent(input), id, schema: SCHEMA_VERSION, ts };
}

/**
 * Decode one raw log line into a stamped event.
 * Throws with a precise reason when the line is not valid JSON or fails schema validation.
 */
export function decodeLine(line: string): InterruptEvent {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new Error("line is not valid JSON");
  }
  return validateInterruptEvent(value);
}

/**
 * Best-effort decode used by replay: returns the event or the failure reason.
 */
export function tryDecodeLine(
  line: string,
): { ok: true; event: InterruptEvent } | { ok: false; reason: string } {
  try {
    return { ok: true, event: decodeLine(line) };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}