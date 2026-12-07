/**
 * Decision engine — turns every interrupt into an explicit, logged decision
 * (allow / mute / defer / batch / badge-only) with a human-readable reason,
 * backed by an append-only decision log that supports `undo`.
 *
 * Two pieces:
 *
 *   1. `decideInterrupt(event, rules, options)` — pure function. Finds the
 *      first matching rule (priority order, expired rules never match) and
 *      returns a `DecisionDraft`: the action to take plus a reason that names
 *      the rule (or explains the default allow).
 *
 *   2. `DecisionLogStore` — append-only JSONL decision log behind the same
 *      `LogStorage` port as the interrupt log. Every `record` appends a
 *      `decide` entry; every `undo` appends an `undo` entry. Nothing is ever
 *      rewritten or deleted. Replaying the log maintains a per-event stack of
 *      decisions, so the current decision for an event is the top of its
 *      stack — and undoing the top restores the previous decision (or reverts
 *      to "no decision", i.e. allowed by default).
 *
 * Pure logic only — no node:*, no dom. All timestamps come from the Clock.
 */

import type { InterruptEvent } from "./schema.js";
import { findMatchingRule, type Rule, type RuleActionType } from "./rules.js";
import type { Clock, LogStorage } from "./index.js";

/** What the decision engine decided to do with an interrupt. */
export type DecisionAction = RuleActionType;

/** The valid decision actions, in canonical order. */
export const DECISION_ACTIONS: readonly DecisionAction[] = [
  "allow",
  "mute",
  "defer",
  "batch",
  "badge-only",
];

/** The outcome of deciding one interrupt, before the log stamps id/ts. */
export interface DecisionDraft {
  /** Id of the interrupt event being decided. */
  eventId: string;
  /** What to do with the interrupt. */
  action: DecisionAction;
  /** Human-readable reason (names the matching rule, or the default allow). */
  reason: string;
  /** Id of the rule that produced this decision; null for a default allow. */
  ruleId: string | null;
}

/** A fully-stamped decision as stored in the decision log. */
export interface Decision extends DecisionDraft {
  /** Stable unique id assigned by the log at record time (`d{n}`). */
  id: string;
  /** Epoch ms when the decision was recorded, from the injected Clock. */
  ts: number;
}

/** One line of the append-only decision log. */
export interface DecisionEntry {
  /** Stable unique id (`d{n}`, 1-based position in the log). */
  id: string;
  /** Epoch ms when the entry was appended. */
  ts: number;
  /** `decide` records a decision; `undo` reverses the current one. */
  kind: "decide" | "undo";
  /** decide: the interrupt being decided. */
  eventId?: string;
  /** decide: the action taken. */
  action?: DecisionAction;
  /** decide: human-readable reason. */
  reason?: string;
  /** decide: matching rule id, or null for a default allow. */
  ruleId?: string | null;
  /** undo: id of the decision entry being reversed. */
  targetDecisionId?: string;
}

/** Result of a full replay of the decision log. */
export interface DecisionReplayResult {
  /** Valid entries in log order. */
  entries: DecisionEntry[];
  /** Lines that failed to parse or validate, with 1-based line numbers. */
  corrupt: { line: number; raw: string; reason: string }[];
  /** Current decision per event id (top of each event's stack). */
  current: Map<string, Decision>;
}

/** Options for `decideInterrupt`. */
export interface DecideOptions {
  /** Epoch ms "now": used for rule expiry. */
  now: number;
  /** Size of the burst this event belongs to (1 when not bursty). */
  burstSize?: number;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

/**
 * Decide what to do with one interrupt under a rule set.
 *
 * The first matching rule (priority order, expired rules never match) wins and
 * its action becomes the decision; when nothing matches the interrupt is
 * allowed by default. The reason always names the rule or explains the default.
 */
export function decideInterrupt(
  event: InterruptEvent,
  rules: readonly Rule[],
  options: DecideOptions,
): DecisionDraft {
  const rule = findMatchingRule(rules, {
    app: event.app,
    sender: event.sender,
    title: event.title,
    ts: event.ts,
    task: event.task,
    burstSize: options.burstSize ?? 1,
  }, options.now);

  if (rule === null) {
    return {
      eventId: event.id,
      action: "allow",
      reason: "no rule matched — allowed by default",
      ruleId: null,
    };
  }
  return {
    eventId: event.id,
    action: rule.action.type,
    reason: `rule "${rule.name}" (${rule.id}) matched — ${rule.action.type}`,
    ruleId: rule.id,
  };
}

/** Validate an unknown value as a DecisionEntry; throws with a precise reason. */
export function validateDecisionEntry(value: unknown): DecisionEntry {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("decision entry must be a JSON object");
  }
  const v = value as Record<string, unknown>;
  if (!isNonEmptyString(v["id"])) {
    throw new Error(`field "id" must be a non-empty string`);
  }
  if (typeof v["ts"] !== "number" || !Number.isFinite(v["ts"]) || v["ts"] < 0) {
    throw new Error(`field "ts" must be a non-negative finite number`);
  }
  if (v["kind"] !== "decide" && v["kind"] !== "undo") {
    throw new Error(`field "kind" must be "decide" or "undo"`);
  }
  const entry: DecisionEntry = { id: v["id"] as string, ts: v["ts"] as number, kind: v["kind"] };
  if (v["kind"] === "decide") {
    if (!isNonEmptyString(v["eventId"])) {
      throw new Error(`field "eventId" must be a non-empty string for a decide entry`);
    }
    if (!isNonEmptyString(v["action"]) || !DECISION_ACTIONS.includes(v["action"] as DecisionAction)) {
      throw new Error(
        `field "action" must be one of ${DECISION_ACTIONS.map((a) => `"${a}"`).join(", ")} for a decide entry`,
      );
    }
    if (!isNonEmptyString(v["reason"])) {
      throw new Error(`field "reason" must be a non-empty string for a decide entry`);
    }
    if (v["ruleId"] !== null && v["ruleId"] !== undefined && !isNonEmptyString(v["ruleId"])) {
      throw new Error(`field "ruleId" must be a non-empty string or null for a decide entry`);
    }
    entry.eventId = v["eventId"] as string;
    entry.action = v["action"] as DecisionAction;
    entry.reason = v["reason"] as string;
    entry.ruleId = (v["ruleId"] as string | null | undefined) ?? null;
  } else {
    if (!isNonEmptyString(v["targetDecisionId"])) {
      throw new Error(`field "targetDecisionId" must be a non-empty string for an undo entry`);
    }
    entry.targetDecisionId = v["targetDecisionId"] as string;
  }
  return entry;
}

/** Fixed key order for stable, diff-friendly decision-log lines. */
const ENTRY_KEY_ORDER = [
  "id",
  "ts",
  "kind",
  "eventId",
  "action",
  "reason",
  "ruleId",
  "targetDecisionId",
] as const;

/** Serialize a decision entry to exactly one JSONL line (no trailing newline). */
export function encodeDecisionEntry(entry: DecisionEntry): string {
  const obj: Record<string, unknown> = {};
  for (const key of ENTRY_KEY_ORDER) {
    obj[key] = (entry as unknown as Record<string, unknown>)[key];
  }
  return JSON.stringify(obj);
}

/** Best-effort decode of one decision-log line. */
function tryDecodeEntry(
  line: string,
): { ok: true; entry: DecisionEntry } | { ok: false; reason: string } {
  try {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new Error("line is not valid JSON");
    }
    return { ok: true, entry: validateDecisionEntry(value) };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Append-only decision log.
 *
 * - `record(draft)` stamps id (`d{n}`) and ts from the Clock and appends a
 *   `decide` entry.
 * - `undo(decisionId)` appends an `undo` entry that reverses the *current*
 *   decision for that event; the previous decision (if any) becomes current
 *   again, so undo restores the original decision.
 * - `replay()` re-reads the whole log, recovering corrupt lines instead of
 *   failing, and computes the current decision per event.
 */
export class DecisionLogStore {
  private readonly storage: LogStorage;
  private readonly clock: Clock;

  constructor(storage: LogStorage, clock: Clock) {
    this.storage = storage;
    this.clock = clock;
  }

  /** Record a decision draft; returns the stamped decision that was written. */
  record(draft: DecisionDraft): Decision {
    const entryCount = this.replay().entries.length;
    const decision: Decision = {
      id: `d${entryCount + 1}`,
      ts: this.clock.now(),
      eventId: draft.eventId,
      action: draft.action,
      reason: draft.reason,
      ruleId: draft.ruleId,
    };
    const entry: DecisionEntry = {
      id: decision.id,
      ts: decision.ts,
      kind: "decide",
      eventId: decision.eventId,
      action: decision.action,
      reason: decision.reason,
      ruleId: decision.ruleId,
    };
    this.storage.append(encodeDecisionEntry(entry) + "\n");
    return decision;
  }

  /**
   * Undo a recorded decision by appending an `undo` entry.
   *
   * Throws when the decision id is unknown, or when it is no longer the
   * current decision for its event (already undone or superseded by a later
   * decision). Returns the undo entry that was appended.
   */
  undo(decisionId: string): DecisionEntry {
    const { entries } = this.replay();
    const target = entries.find((e) => e.kind === "decide" && e.id === decisionId);
    if (target === undefined || target.eventId === undefined) {
      throw new Error(`no decision with id "${decisionId}"`);
    }
    const current = this.currentDecision(target.eventId);
    if (current === null || current.id !== decisionId) {
      throw new Error(
        `decision "${decisionId}" is no longer current for event "${target.eventId}"`,
      );
    }
    const entry: DecisionEntry = {
      id: `d${entries.length + 1}`,
      ts: this.clock.now(),
      kind: "undo",
      targetDecisionId: decisionId,
    };
    this.storage.append(encodeDecisionEntry(entry) + "\n");
    return entry;
  }

  /** Replay the whole decision log: entries, corrupt lines, current decisions. */
  replay(): DecisionReplayResult {
    const text = this.storage.read();
    const entries: DecisionEntry[] = [];
    const corrupt: DecisionReplayResult["corrupt"] = [];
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
      const result = tryDecodeEntry(raw);
      if (result.ok) {
        entries.push(result.entry);
      } else {
        corrupt.push({ line: i + 1, raw, reason: result.reason });
      }
    }

    // Per-event stacks: a decide pushes, an undo pops the top decision.
    const stacks = new Map<string, Decision[]>();
    const current = new Map<string, Decision>();
    for (const entry of entries) {
      if (entry.kind === "decide") {
        const eventId = entry.eventId as string;
        const decision: Decision = {
          id: entry.id,
          ts: entry.ts,
          eventId,
          action: entry.action as DecisionAction,
          reason: entry.reason as string,
          ruleId: entry.ruleId ?? null,
        };
        const stack = stacks.get(eventId);
        if (stack) {
          stack.push(decision);
        } else {
          stacks.set(eventId, [decision]);
        }
        current.set(eventId, decision);
      } else {
        // Undo: pop the top decision of the target's event.
        const target = entries.find(
          (e) => e.kind === "decide" && e.id === entry.targetDecisionId,
        );
        if (target === undefined || target.eventId === undefined) {
          continue; // Target unknown (e.g. its line was corrupt): ignore.
        }
        const stack = stacks.get(target.eventId);
        if (stack !== undefined && stack.length > 0) {
          stack.pop();
          const top = stack[stack.length - 1];
          if (top !== undefined) {
            current.set(target.eventId, top);
          } else {
            current.delete(target.eventId);
          }
        }
      }
    }

    return { entries, corrupt, current };
  }

  /** The current decision for an event, or null when allowed by default. */
  currentDecision(eventId: string): Decision | null {
    return this.replay().current.get(eventId) ?? null;
  }

  /** Total number of valid entries currently in the log (decide + undo). */
  count(): number {
    return this.replay().entries.length;
  }
}

/**
 * In-memory LogStorage for the decision log — used by tests and by hosts that
 * keep the log in memory. (The interrupt log's MemoryLogStorage is reused via
 * the shared LogStorage port; this re-export keeps imports local.)
 */
export { MemoryLogStorage as MemoryDecisionStorage } from "./log.js";