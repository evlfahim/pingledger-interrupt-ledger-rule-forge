/**
 * Rule DSL — declarative JSON rules that turn interrupt history into
 * executable behavior (mute / defer / batch / badge-only / allow).
 *
 * A rule is a set of matchers (all must pass) plus one action:
 *
 *   {
 *     "id": "rule-0001",
 *     "name": "Slack #general before 10:00 -> digest",
 *     "match": {
 *       "app": "Slack",
 *       "sender": "#general",
 *       "titleRegex": "new mentions",
 *       "fingerprint": "fp1-abcd1234",
 *       "timeWindow": { "startHour": 0, "endHour": 10 },
 *       "task": null,
 *       "minBurst": 3
 *     },
 *     "action": { "type": "defer", "digestAt": [10, 13, 16] },
 *     "priority": 10,
 *     "expiresAt": 1735689600000
 *   }
 *
 * Semantics:
 *   - Every present matcher must match; absent matchers are wildcards.
 *   - `task: null` matches events with no active task; a string matches
 *     exactly (case-insensitive).
 *   - `timeWindow` uses local hours; startHour <= endHour means a normal
 *     window, startHour > endHour wraps past midnight (e.g. 22 -> 6).
 *   - `minBurst` matches when the event's burst contains at least N events.
 *   - Rules are evaluated in priority order (higher priority first, ties
 *     broken by earlier createdAt, then id); the first match wins.
 *   - Expired rules never match; `expiresAt` is epoch ms.
 *
 * Pure logic only — no node:*, no dom. All time math uses injected values.
 */

import { fingerprint } from "./normalize.js";

/** Schema version stamped into every serialized rule file. */
export const RULE_SCHEMA_VERSION = 1;

/** What a matched interrupt should do. */
export type RuleActionType = "mute" | "defer" | "batch" | "badge-only" | "allow";

/** The action half of a rule. */
export interface RuleAction {
  /** What to do with matched interrupts. */
  type: RuleActionType;
  /**
   * Local hours (0-23) at which deferred items are delivered as a digest.
   * Only meaningful for `defer`; defaults to [9, 13, 17] when omitted.
   */
  digestAt?: number[];
}

/** A local time-of-day window in hours (0-23). startHour > endHour wraps midnight. */
export interface TimeWindow {
  /** Inclusive start hour, local time, 0-23. */
  startHour: number;
  /** Inclusive end hour, local time, 0-23. */
  endHour: number;
}

/** The matcher half of a rule. Every present field must match. */
export interface RuleMatch {
  /** App name, exact match (case-insensitive). */
  app?: string;
  /** Sender/channel/address, exact match (case-insensitive). */
  sender?: string;
  /** Case-insensitive substring match against the raw title. */
  titleRegex?: string;
  /**
   * Case-insensitive substring exclusions against the raw title: the event
   * matches only when its title contains NONE of these strings. Used by the
   * feedback loop to keep urgent-looking titles out of a tightened rule.
   */
  excludeTitle?: string[];
  /** Normalization fingerprint of the title, exact match. */
  fingerprint?: string;
  /** Local time-of-day window the event must fall in. */
  timeWindow?: TimeWindow;
  /**
   * Active-task requirement:
   * - absent: any task state matches
   * - null: only events with no active task match
   * - string: only events whose task equals it (case-insensitive) match
   */
  task?: string | null;
  /** Match only when the event's burst contains at least this many events. */
  minBurst?: number;
}

/** A fully-validated rule. */
export interface Rule {
  /** Stable unique id. */
  id: string;
  /** Human-readable name. */
  name: string;
  /** Matchers; all present fields must match. */
  match: RuleMatch;
  /** The action to take on match. */
  action: RuleAction;
  /** Higher priority wins; ties broken by createdAt then id. */
  priority: number;
  /** Epoch ms when the rule was created. */
  createdAt: number;
  /** Epoch ms after which the rule stops matching; null = never expires. */
  expiresAt: number | null;
}

/** A rule file as stored on disk / in chrome.storage. */
export interface RuleFile {
  /** Schema version of this file. */
  schema: number;
  /** Rules in any order; evaluation order is derived from priority. */
  rules: Rule[];
}

/** The fields of an interrupt a rule can match against. */
export interface RuleInput {
  app: string;
  sender: string;
  title: string;
  /** Epoch ms of the interrupt. */
  ts: number;
  /** Active task at capture time, or null. */
  task: string | null;
  /** Size of the burst this event belongs to (1 when not bursty). */
  burstSize?: number;
}

const ACTION_TYPES: readonly RuleActionType[] = [
  "mute",
  "defer",
  "batch",
  "badge-only",
  "allow",
];

/** Default digest hours used when a defer action omits `digestAt`. */
export const DEFAULT_DIGEST_AT: readonly number[] = [9, 13, 17];

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

function isHour(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 23;
}

function validateAction(value: unknown, path: string): RuleAction {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${path} must be a JSON object`);
  }
  const v = value as Record<string, unknown>;
  if (!isNonEmptyString(v["type"]) || !ACTION_TYPES.includes(v["type"] as RuleActionType)) {
    throw new Error(
      `${path}.type must be one of ${ACTION_TYPES.map((t) => `"${t}"`).join(", ")}`,
    );
  }
  const action: RuleAction = { type: v["type"] as RuleActionType };
  if (v["digestAt"] !== undefined) {
    const digestAt = v["digestAt"];
    if (
      !Array.isArray(digestAt) ||
      digestAt.length === 0 ||
      !digestAt.every(isHour)
    ) {
      throw new Error(`${path}.digestAt must be a non-empty array of hours (0-23)`);
    }
    action.digestAt = [...(digestAt as number[])].sort((a, b) => a - b);
  }
  return action;
}

function validateMatch(value: unknown, path: string): RuleMatch {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${path} must be a JSON object`);
  }
  const v = value as Record<string, unknown>;
  const match: RuleMatch = {};
  for (const field of ["app", "sender", "titleRegex", "fingerprint"] as const) {
    if (v[field] !== undefined) {
      if (!isNonEmptyString(v[field])) {
        throw new Error(`${path}.${field} must be a non-empty string`);
      }
      match[field] = v[field] as string;
    }
  }
  if (v["excludeTitle"] !== undefined) {
    const ex = v["excludeTitle"];
    if (
      !Array.isArray(ex) ||
      ex.length === 0 ||
      !ex.every((x) => isNonEmptyString(x))
    ) {
      throw new Error(`${path}.excludeTitle must be a non-empty array of non-empty strings`);
    }
    match.excludeTitle = [...(ex as string[])];
  }
  if (v["timeWindow"] !== undefined) {
    const tw = v["timeWindow"];
    if (typeof tw !== "object" || tw === null || Array.isArray(tw)) {
      throw new Error(`${path}.timeWindow must be a JSON object`);
    }
    const twv = tw as Record<string, unknown>;
    if (!isHour(twv["startHour"]) || !isHour(twv["endHour"])) {
      throw new Error(`${path}.timeWindow hours must be integers in 0-23`);
    }
    match.timeWindow = {
      startHour: twv["startHour"] as number,
      endHour: twv["endHour"] as number,
    };
  }
  if (v["task"] !== undefined) {
    if (v["task"] !== null && !isNonEmptyString(v["task"])) {
      throw new Error(`${path}.task must be a non-empty string or null`);
    }
    match.task = (v["task"] as string | null) ?? null;
  }
  if (v["minBurst"] !== undefined) {
    const mb = v["minBurst"];
    if (typeof mb !== "number" || !Number.isInteger(mb) || mb < 1) {
      throw new Error(`${path}.minBurst must be an integer >= 1`);
    }
    match.minBurst = mb;
  }
  return match;
}

/**
 * Validate an unknown value as a Rule.
 * Throws with a precise reason on the first invalid field.
 */
export function validateRule(value: unknown): Rule {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("rule must be a JSON object");
  }
  const v = value as Record<string, unknown>;
  if (!isNonEmptyString(v["id"])) {
    throw new Error(`field "id" must be a non-empty string`);
  }
  if (!isNonEmptyString(v["name"])) {
    throw new Error(`field "name" must be a non-empty string`);
  }
  if (typeof v["priority"] !== "number" || !Number.isFinite(v["priority"])) {
    throw new Error(`field "priority" must be a finite number`);
  }
  if (typeof v["createdAt"] !== "number" || !Number.isFinite(v["createdAt"]) || v["createdAt"] < 0) {
    throw new Error(`field "createdAt" must be a non-negative finite number`);
  }
  if (v["expiresAt"] !== null && v["expiresAt"] !== undefined) {
    if (typeof v["expiresAt"] !== "number" || !Number.isFinite(v["expiresAt"]) || v["expiresAt"] < 0) {
      throw new Error(`field "expiresAt" must be a non-negative finite number or null`);
    }
  }
  return {
    id: v["id"] as string,
    name: v["name"] as string,
    match: validateMatch(v["match"], "match"),
    action: validateAction(v["action"], "action"),
    priority: v["priority"] as number,
    createdAt: v["createdAt"] as number,
    expiresAt: (v["expiresAt"] as number | null | undefined) ?? null,
  };
}

/**
 * Validate an unknown value as a RuleFile.
 * Throws with a precise reason on the first invalid field.
 */
export function validateRuleFile(value: unknown): RuleFile {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("rule file must be a JSON object");
  }
  const v = value as Record<string, unknown>;
  if (v["schema"] !== RULE_SCHEMA_VERSION) {
    throw new Error(`field "schema" must be ${RULE_SCHEMA_VERSION}`);
  }
  if (!Array.isArray(v["rules"])) {
    throw new Error(`field "rules" must be an array`);
  }
  const seen = new Set<string>();
  const rules: Rule[] = [];
  v["rules"].forEach((raw, i) => {
    const rule = validateRule(raw);
    if (seen.has(rule.id)) {
      throw new Error(`duplicate rule id "${rule.id}" at index ${i}`);
    }
    seen.add(rule.id);
    rules.push(rule);
  });
  return { schema: RULE_SCHEMA_VERSION, rules };
}

/** Parse a JSON string as a RuleFile (validate + duplicate-id check). */
export function parseRuleFile(json: string): RuleFile {
  return validateRuleFile(JSON.parse(json));
}

/** Serialize a RuleFile to stable JSON (schema first, rules sorted by priority). */
export function serializeRuleFile(file: RuleFile): string {
  const sorted = sortRules(file.rules);
  return JSON.stringify({ schema: RULE_SCHEMA_VERSION, rules: sorted }, null, 2);
}

/**
 * Sort rules into evaluation order: priority descending, then createdAt
 * ascending (older rules win ties), then id ascending for determinism.
 */
export function sortRules(rules: readonly Rule[]): Rule[] {
  return [...rules].sort(
    (a, b) =>
      b.priority - a.priority || a.createdAt - b.createdAt || a.id.localeCompare(b.id),
  );
}

/** Whether a rule is expired at the given time (epoch ms). */
export function isExpired(rule: Rule, now: number): boolean {
  return rule.expiresAt !== null && rule.expiresAt <= now;
}

/** Whether a local hour falls inside a time window (wraps past midnight). */
export function hourInWindow(hour: number, window: TimeWindow): boolean {
  const { startHour, endHour } = window;
  if (startHour <= endHour) {
    return hour >= startHour && hour <= endHour;
  }
  // Wrapping window, e.g. 22 -> 6: hour >= 22 or hour <= 6.
  return hour >= startHour || hour <= endHour;
}

/**
 * Check whether a single rule matches an interrupt at the given time.
 * Expired rules never match.
 */
export function ruleMatches(rule: Rule, input: RuleInput, now: number): boolean {
  if (isExpired(rule, now)) {
    return false;
  }
  const m = rule.match;
  if (m.app !== undefined && m.app.toLowerCase() !== input.app.toLowerCase()) {
    return false;
  }
  if (m.sender !== undefined && m.sender.toLowerCase() !== input.sender.toLowerCase()) {
    return false;
  }
  if (m.titleRegex !== undefined && !input.title.toLowerCase().includes(m.titleRegex.toLowerCase())) {
    return false;
  }
  if (m.excludeTitle !== undefined) {
    const lowerTitle = input.title.toLowerCase();
    if (m.excludeTitle.some((ex) => lowerTitle.includes(ex.toLowerCase()))) {
      return false;
    }
  }
  if (m.fingerprint !== undefined && m.fingerprint !== fingerprint(input.title)) {
    return false;
  }
  if (m.timeWindow !== undefined && !hourInWindow(new Date(input.ts).getHours(), m.timeWindow)) {
    return false;
  }
  if (m.task !== undefined) {
    if (m.task === null) {
      if (input.task !== null) {
        return false;
      }
    } else if (input.task === null || m.task.toLowerCase() !== input.task.toLowerCase()) {
      return false;
    }
  }
  if (m.minBurst !== undefined && (input.burstSize ?? 1) < m.minBurst) {
    return false;
  }
  return true;
}

/**
 * Find the first rule that matches an interrupt, in evaluation order.
 * Returns null when nothing matches (the interrupt is allowed by default).
 */
export function findMatchingRule(
  rules: readonly Rule[],
  input: RuleInput,
  now: number,
): Rule | null {
  for (const rule of sortRules(rules)) {
    if (ruleMatches(rule, input, now)) {
      return rule;
    }
  }
  return null;
}

/**
 * Build a rule from a partial spec, filling in defaults.
 * `id` is required; `priority` defaults to 0, `expiresAt` to null.
 */
export function makeRule(spec: {
  id: string;
  name: string;
  match: RuleMatch;
  action: RuleAction;
  priority?: number;
  createdAt: number;
  expiresAt?: number | null;
}): Rule {
  return validateRule({
    id: spec.id,
    name: spec.name,
    match: spec.match,
    action: spec.action,
    priority: spec.priority ?? 0,
    createdAt: spec.createdAt,
    expiresAt: spec.expiresAt ?? null,
  });
}