/**
 * "Missed it" feedback loop — the safety valve of the rule system.
 *
 * When a suppressed interrupt turns out to have been important, the user marks
 * it *missed*. The loop then:
 *
 *   1. Records the miss in an append-only feedback log (never rewritten).
 *   2. Undoes the offending decision so the item is delivered again.
 *   3. Auto-tightens the offending rule: it is re-forged as a narrower rule
 *      that excludes urgent-looking titles (urgent / deadline / interview / ...)
 *      and gets a higher priority so it keeps winning over looser rules.
 *   4. Reports threshold drift: how the rule's backtest risk score moved
 *      against the review threshold after tightening.
 *
 * The rule file is never mutated in place — tightening produces a new rule
 * (id suffixed `-t{n}`) and the old rule is removed, so the change is a
 * visible, reviewable diff.
 *
 * Pure logic only — no node:*, no dom. All time math uses injected values.
 */

import type { InterruptEvent } from "./schema.js";
import {
  DEFAULT_URGENT_KEYWORDS,
  DEFAULT_REVIEW_THRESHOLD,
  backtestRule,
  type BacktestOptions,
  type BacktestReport,
} from "./backtest.js";
import {
  type Rule,
  type RuleFile,
  type RuleMatch,
} from "./rules.js";
import type { Clock, LogStorage } from "./index.js";
import type { Decision, DecisionEntry } from "./decide.js";

/** How many times a rule may be tightened before the loop stops auto-tightening. */
export const MAX_TIGHTENINGS = 3;

/** Priority bump applied to a re-forged (tightened) rule. */
export const TIGHTENING_PRIORITY_BUMP = 100;

/** One line of the append-only feedback log. */
export interface FeedbackEntry {
  /** Stable unique id (`f{n}`, 1-based position in the log). */
  id: string;
  /** Epoch ms when the miss was recorded, from the injected Clock. */
  ts: number;
  /** The missed (suppressed) interrupt. */
  eventId: string;
  /** The decision that suppressed it. */
  decisionId: string;
  /** The rule that produced the decision. */
  ruleId: string;
  /** The rule id after tightening (null when no tightening was possible). */
  tightenedTo: string | null;
  /** Risk score before tightening, or null when the rule is gone. */
  riskBefore: number | null;
  /** Risk score after tightening, or null when the rule is gone. */
  riskAfter: number | null;
  /** The review threshold that was compared against. */
  reviewThreshold: number;
  /** True when riskAfter >= reviewThreshold (tightening was not enough). */
  stillRisky: boolean;
}

/** Result of replaying the feedback log. */
export interface FeedbackReplayResult {
  /** Valid entries in log order. */
  entries: FeedbackEntry[];
  /** Lines that failed to parse or validate, with 1-based line numbers. */
  corrupt: { line: number; raw: string; reason: string }[];
}

/** Options for `markMissed`. */
export interface MissedOptions {
  /**
   * Keywords scanned (case-insensitive) against titles; titles containing any
   * of them are excluded from the tightened rule. Defaults to
   * DEFAULT_URGENT_KEYWORDS.
   */
  urgentKeywords?: readonly string[];
  /** Review threshold used for the drift report. Defaults to 0.5. */
  reviewThreshold?: number;
  /** Days before `now` the backtest considers for first-seen senders. */
  firstSeenWindowDays?: number;
}

/** The outcome of marking one suppressed interrupt as missed. */
export interface MissedResult {
  /** The feedback entry that was appended. */
  entry: FeedbackEntry;
  /** The decision that was undone (its suppression is reverted). */
  undoneDecision: Decision;
  /** The tightened replacement rule, or null when no tightening was possible. */
  tightenedRule: Rule | null;
  /** The rule file after tightening (old rule removed, new one added). */
  ruleFile: RuleFile;
  /** Backtest report of the tightened rule (null when no tightening happened). */
  backtestAfter: BacktestReport | null;
  /** riskAfter - riskBefore (null when either side is unavailable). */
  drift: number | null;
  /** True when the tightened rule still scores at/above the review threshold. */
  stillRisky: boolean;
}

/**
 * Append-only feedback log.
 *
 * Every miss appends one entry; nothing is ever rewritten or deleted. The
 * log is the audit trail that lets the UI report threshold drift over time.
 */
export class FeedbackLogStore {
  private readonly storage: LogStorage;
  private readonly clock: Clock;

  constructor(storage: LogStorage, clock: Clock) {
    this.storage = storage;
    this.clock = clock;
  }

  /** Record a miss; returns the stamped entry that was written. */
  record(input: {
    eventId: string;
    decisionId: string;
    ruleId: string;
    tightenedTo: string | null;
    riskBefore: number | null;
    riskAfter: number | null;
    reviewThreshold: number;
    stillRisky: boolean;
  }): FeedbackEntry {
    const entryCount = this.replay().entries.length;
    const entry: FeedbackEntry = {
      id: `f${entryCount + 1}`,
      ts: this.clock.now(),
      eventId: input.eventId,
      decisionId: input.decisionId,
      ruleId: input.ruleId,
      tightenedTo: input.tightenedTo,
      riskBefore: input.riskBefore,
      riskAfter: input.riskAfter,
      reviewThreshold: input.reviewThreshold,
      stillRisky: input.stillRisky,
    };
    this.storage.append(encodeFeedbackEntry(entry) + "\n");
    return entry;
  }

  /** Replay the whole feedback log, recovering corrupt lines instead of failing. */
  replay(): FeedbackReplayResult {
    const text = this.storage.read();
    const entries: FeedbackEntry[] = [];
    const corrupt: FeedbackReplayResult["corrupt"] = [];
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
      try {
        entries.push(validateFeedbackEntry(JSON.parse(raw)));
      } catch (err) {
        corrupt.push({
          line: i + 1,
          raw,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return { entries, corrupt };
  }

  /** Total number of valid entries currently in the log. */
  count(): number {
    return this.replay().entries.length;
  }
}

/** Validate an unknown value as a FeedbackEntry; throws with a precise reason. */
export function validateFeedbackEntry(value: unknown): FeedbackEntry {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("feedback entry must be a JSON object");
  }
  const v = value as Record<string, unknown>;
  if (typeof v["id"] !== "string" || v["id"] === "") {
    throw new Error(`field "id" must be a non-empty string`);
  }
  if (typeof v["ts"] !== "number" || !Number.isFinite(v["ts"]) || v["ts"] < 0) {
    throw new Error(`field "ts" must be a non-negative finite number`);
  }
  for (const field of ["eventId", "decisionId", "ruleId"] as const) {
    if (typeof v[field] !== "string" || v[field] === "") {
      throw new Error(`field "${field}" must be a non-empty string`);
    }
  }
  if (v["tightenedTo"] !== null && (typeof v["tightenedTo"] !== "string" || v["tightenedTo"] === "")) {
    throw new Error(`field "tightenedTo" must be a non-empty string or null`);
  }
  for (const field of ["riskBefore", "riskAfter"] as const) {
    const x = v[field];
    if (x !== null && (typeof x !== "number" || !Number.isFinite(x) || x < 0 || x > 1)) {
      throw new Error(`field "${field}" must be a number in 0..1 or null`);
    }
  }
  if (typeof v["reviewThreshold"] !== "number" || !Number.isFinite(v["reviewThreshold"])) {
    throw new Error(`field "reviewThreshold" must be a finite number`);
  }
  if (typeof v["stillRisky"] !== "boolean") {
    throw new Error(`field "stillRisky" must be a boolean`);
  }
  return {
    id: v["id"] as string,
    ts: v["ts"] as number,
    eventId: v["eventId"] as string,
    decisionId: v["decisionId"] as string,
    ruleId: v["ruleId"] as string,
    tightenedTo: (v["tightenedTo"] as string | null) ?? null,
    riskBefore: (v["riskBefore"] as number | null) ?? null,
    riskAfter: (v["riskAfter"] as number | null) ?? null,
    reviewThreshold: v["reviewThreshold"] as number,
    stillRisky: v["stillRisky"] as boolean,
  };
}

/** Fixed key order for stable, diff-friendly feedback-log lines. */
const FEEDBACK_KEY_ORDER = [
  "id",
  "ts",
  "eventId",
  "decisionId",
  "ruleId",
  "tightenedTo",
  "riskBefore",
  "riskAfter",
  "reviewThreshold",
  "stillRisky",
] as const;

/** Serialize a feedback entry to exactly one JSONL line (no trailing newline). */
export function encodeFeedbackEntry(entry: FeedbackEntry): string {
  const obj: Record<string, unknown> = {};
  for (const key of FEEDBACK_KEY_ORDER) {
    obj[key] = (entry as unknown as Record<string, unknown>)[key];
  }
  return JSON.stringify(obj);
}

/** Count how many `-t{n}` tightening suffixes a rule id already carries. */
export function tighteningCount(ruleId: string): number {
  const m = /-t(\d+)$/.exec(ruleId);
  return m && m[1] !== undefined ? Number(m[1]) : 0;
}

/**
 * Build the tightened matcher for a rule: keep every existing matcher and add
 * `excludeTitle` entries for the urgent-looking keywords, so titles containing
 * any of them (urgent / deadline / interview / ...) no longer match.
 *
 * Existing exclusions are preserved and extended.
 */
export function tightenMatch(
  match: RuleMatch,
  urgentKeywords: readonly string[],
): RuleMatch {
  const keywords = urgentKeywords.filter((k) => k.length > 0);
  const existing = match.excludeTitle ?? [];
  const merged = [...existing];
  for (const k of keywords) {
    if (!merged.includes(k)) {
      merged.push(k);
    }
  }
  return merged.length > 0 ? { ...match, excludeTitle: merged } : { ...match };
}

/**
 * Re-forge a rule as a tighter variant: urgent titles excluded, priority bumped.
 * Returns null when the rule has already been tightened MAX_TIGHTENINGS times.
 */
export function tightenRule(
  rule: Rule,
  options: { urgentKeywords?: readonly string[]; now: number } = { now: 0 },
): Rule | null {
  if (tighteningCount(rule.id) >= MAX_TIGHTENINGS) {
    return null;
  }
  const urgentKeywords = options.urgentKeywords ?? DEFAULT_URGENT_KEYWORDS;
  const next = tighteningCount(rule.id) + 1;
  return {
    ...rule,
    id: `${rule.id}-t${next}`,
    name: `${rule.name} (tightened: urgent titles excluded)`,
    match: tightenMatch(rule.match, urgentKeywords),
    priority: rule.priority + TIGHTENING_PRIORITY_BUMP,
    createdAt: options.now,
  };
}

/**
 * Mark a suppressed interrupt as missed: undo its decision, auto-tighten the
 * offending rule, and report threshold drift.
 *
 * Preconditions (all throw with a precise reason):
 *   - the event exists in the interrupt log;
 *   - it has a current decision whose action is not `allow` (it was suppressed);
 *   - the decision references a rule that still exists in the rule file.
 *
 * Side effects (append-only): one feedback-log entry and one decision-log undo.
 * The returned rule file is the new file to persist (old rule removed, the
 * tightened replacement added).
 */
export function markMissed(
  eventId: string,
  deps: {
    events: readonly InterruptEvent[];
    ruleFile: RuleFile;
    currentDecision: Decision | null;
    undoDecision: (decisionId: string) => DecisionEntry;
    feedback: FeedbackLogStore;
    backtestOptions?: BacktestOptions;
    missedOptions?: MissedOptions;
  },
): MissedResult {
  const missedOptions = deps.missedOptions ?? {};
  const reviewThreshold = missedOptions.reviewThreshold ?? DEFAULT_REVIEW_THRESHOLD;
  const urgentKeywords = missedOptions.urgentKeywords ?? DEFAULT_URGENT_KEYWORDS;

  const event = deps.events.find((e) => e.id === eventId);
  if (event === undefined) {
    throw new Error(`no event with id "${eventId}"`);
  }
  const decision = deps.currentDecision;
  if (decision === null) {
    throw new Error(`event "${eventId}" has no current decision — nothing was suppressed`);
  }
  if (decision.action === "allow") {
    throw new Error(`event "${eventId}" was allowed, not suppressed — nothing to tighten`);
  }
  const ruleId = decision.ruleId;
  if (ruleId === null) {
    throw new Error(`event "${eventId}" was decided without a rule — nothing to tighten`);
  }
  const rule = deps.ruleFile.rules.find((r) => r.id === ruleId);
  if (rule === undefined) {
    throw new Error(`rule "${ruleId}" referenced by the decision no longer exists`);
  }

  // Risk before tightening: backtest the offending rule over the full history.
  const backtestOpts: BacktestOptions = {
    now: deps.backtestOptions?.now ?? 0,
    reviewThreshold,
    urgentKeywords,
    ...(deps.backtestOptions?.firstSeenWindowDays !== undefined
      ? { firstSeenWindowDays: deps.backtestOptions.firstSeenWindowDays }
      : {}),
  };
  const reportBefore = backtestRule(rule, deps.events, backtestOpts);
  const riskBefore = reportBefore.suppressedCount > 0 ? reportBefore.riskScore : null;

  // Undo the suppression so the missed item is delivered again.
  deps.undoDecision(decision.id);

  // Auto-tighten: re-forge the rule without urgent titles, bump priority.
  const tightened = tightenRule(rule, { urgentKeywords, now: backtestOpts.now });
  const ruleFile: RuleFile =
    tightened === null
      ? { schema: deps.ruleFile.schema, rules: [...deps.ruleFile.rules] }
      : {
          schema: deps.ruleFile.schema,
          rules: [
            ...deps.ruleFile.rules.filter((r) => r.id !== rule.id),
            tightened,
          ],
        };

  // Risk after tightening: backtest the replacement over the same history.
  const reportAfter =
    tightened === null ? null : backtestRule(tightened, deps.events, backtestOpts);
  const riskAfter =
    reportAfter !== null && reportAfter.suppressedCount > 0 ? reportAfter.riskScore : null;

  const drift =
    riskBefore !== null && riskAfter !== null ? riskAfter - riskBefore : null;
  const stillRisky =
    reportAfter !== null &&
    reportAfter.suppressedCount > 0 &&
    reportAfter.riskScore >= reviewThreshold;

  const entry = deps.feedback.record({
    eventId,
    decisionId: decision.id,
    ruleId,
    tightenedTo: tightened?.id ?? null,
    riskBefore,
    riskAfter,
    reviewThreshold,
    stillRisky,
  });

  return {
    entry,
    undoneDecision: decision,
    tightenedRule: tightened,
    ruleFile,
    backtestAfter: reportAfter,
    drift,
    stillRisky,
  };
}

/**
 * Threshold drift over time: one row per feedback entry that has both a
 * before and after risk score. `drift` is riskAfter - riskBefore (negative =
 * the tightening worked); `crossedThreshold` is true when the score moved from
 * below to at/above the review threshold (or stayed above it).
 */
export interface DriftReport {
  /** One row per recorded miss with measurable drift. */
  rows: {
    /** The feedback entry the row was derived from. */
    entry: FeedbackEntry;
    /** riskAfter - riskBefore. */
    drift: number;
    /** True when riskAfter >= reviewThreshold. */
    crossedThreshold: boolean;
  }[];
  /** Mean drift across rows (0 when there are no rows). */
  meanDrift: number;
  /** How many rows still sit at/above the review threshold after tightening. */
  stillRiskyCount: number;
}

/** Compute the drift report from a replayed feedback log. */
export function thresholdDrift(replay: FeedbackReplayResult): DriftReport {
  const rows = replay.entries
    .filter((e) => e.riskBefore !== null && e.riskAfter !== null)
    .map((entry) => ({
      entry,
      drift: (entry.riskAfter as number) - (entry.riskBefore as number),
      crossedThreshold: (entry.riskAfter as number) >= entry.reviewThreshold,
    }));
  const meanDrift =
    rows.length > 0 ? rows.reduce((sum, r) => sum + r.drift, 0) / rows.length : 0;
  return {
    rows,
    meanDrift,
    stillRiskyCount: rows.filter((r) => r.crossedThreshold).length,
  };
}