/**
 * Backtester — replays interrupt history through a candidate rule before it is
 * applied, so the user sees what the rule *would have done* to their own past.
 *
 * The report answers three questions:
 *   1. How many interrupts would this rule suppress? (`suppressedCount`)
 *   2. Who would it touch? (`distinctSenders`)
 *   3. How risky is it? (`riskScore`, 0..1) — built from three heuristics:
 *      - urgent keywords in the title (urgent/deadline/interview/...)
 *      - one-off senders (a sender seen exactly once in the whole history)
 *      - first-seen senders (sender whose first appearance is recent)
 *
 * When `riskScore >= reviewThreshold` the report sets `needsReview: true` and
 * the UI/CLI must show a confirmation before applying the rule.
 *
 * Burst sizes for `minBurst` matchers are derived by running the events through
 * the standard clusterer, so backtest semantics match live decision semantics.
 *
 * Pure logic only — no node:*, no dom. All time math uses injected values.
 */

import type { InterruptEvent } from "./schema.js";
import { clusterEvents } from "./cluster.js";
import { ruleMatches, type Rule } from "./rules.js";

/** Default review threshold: at or above this risk score, a human must confirm. */
export const DEFAULT_REVIEW_THRESHOLD = 0.5;

/** Default window (days) in which a sender counts as "first-seen" (recent). */
export const DEFAULT_FIRST_SEEN_WINDOW_DAYS = 7;

/** Default keywords that make a suppressed interrupt look dangerous. */
export const DEFAULT_URGENT_KEYWORDS: readonly string[] = [
  "urgent",
  "deadline",
  "interview",
  "asap",
  "critical",
  "breaking",
  "action required",
];

/** Risk factor names reported per matched event. */
export type RiskFactor = "urgent-keyword" | "one-off-sender" | "first-seen-sender";

/** Per-factor weights; the per-event risk is the sum, capped at 1. */
export const RISK_WEIGHTS: Readonly<Record<RiskFactor, number>> = {
  "urgent-keyword": 0.5,
  "one-off-sender": 0.3,
  "first-seen-sender": 0.2,
};

/** Options for a backtest run. */
export interface BacktestOptions {
  /** Epoch ms "now": used for rule expiry and the first-seen window. */
  now: number;
  /** Risk score at or above which `needsReview` becomes true. Defaults to 0.5. */
  reviewThreshold?: number;
  /** Keywords scanned (case-insensitive) against titles. Defaults to DEFAULT_URGENT_KEYWORDS. */
  urgentKeywords?: readonly string[];
  /** Days before `now` in which a sender's first appearance counts as "first-seen". */
  firstSeenWindowDays?: number;
}

/** One matched event with its risk breakdown. */
export interface BacktestMatchDetail {
  /** Id of the matched event. */
  eventId: string;
  /** Epoch ms of the event. */
  ts: number;
  /** Sender of the event. */
  sender: string;
  /** Raw title of the event. */
  title: string;
  /** Whether this match would actually be suppressed (false for `allow` rules). */
  suppressed: boolean;
  /** Risk factors that fired for this event. */
  riskFactors: RiskFactor[];
  /** Per-event risk in 0..1 (sum of fired factor weights, capped at 1). */
  risk: number;
}

/** The full backtest report for one candidate rule. */
export interface BacktestReport {
  /** Id of the candidate rule. */
  ruleId: string;
  /** The `now` the replay used. */
  now: number;
  /** Total events replayed. */
  totalEvents: number;
  /** Events the rule matched. */
  matchedCount: number;
  /** Events that would be suppressed (matched, and action is not `allow`). */
  suppressedCount: number;
  /** Distinct senders touched by suppressed events. */
  distinctSenders: number;
  /** Average per-event risk across suppressed events, 0..1 (0 when none). */
  riskScore: number;
  /** The threshold that was compared against. */
  reviewThreshold: number;
  /** True when riskScore >= reviewThreshold and something would be suppressed. */
  needsReview: boolean;
  /** How many suppressed events fired each risk factor. */
  riskFactorCounts: Record<RiskFactor, number>;
  /** Per-event match details, in log order. */
  matches: BacktestMatchDetail[];
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Replay `events` through `rule` and report what it would have done.
 *
 * The rule is evaluated exactly as the live decision engine would (via
 * `ruleMatches`), with burst sizes derived from the standard clusterer.
 */
export function backtestRule(
  rule: Rule,
  events: readonly InterruptEvent[],
  options: BacktestOptions,
): BacktestReport {
  const reviewThreshold = options.reviewThreshold ?? DEFAULT_REVIEW_THRESHOLD;
  const urgentKeywords = (options.urgentKeywords ?? DEFAULT_URGENT_KEYWORDS).map((k) =>
    k.toLowerCase(),
  );
  const firstSeenWindowDays = options.firstSeenWindowDays ?? DEFAULT_FIRST_SEEN_WINDOW_DAYS;
  const now = options.now;

  // Derive burst sizes from the standard clusterer so minBurst matchers behave
  // identically here and in live decisions.
  const burstSizes = new Map<string, number>();
  const { clusters } = clusterEvents(events);
  for (const cluster of clusters) {
    for (const burst of cluster.bursts) {
      for (const id of burst.eventIds) {
        burstSizes.set(id, burst.count);
      }
    }
  }

  // Sender frequency over the whole history: for one-off and first-seen checks.
  const senderCounts = new Map<string, number>();
  const senderFirstTs = new Map<string, number>();
  for (const ev of events) {
    const key = ev.sender.toLowerCase();
    senderCounts.set(key, (senderCounts.get(key) ?? 0) + 1);
    const first = senderFirstTs.get(key);
    if (first === undefined || ev.ts < first) {
      senderFirstTs.set(key, ev.ts);
    }
  }

  const suppressive = rule.action.type !== "allow";
  const matches: BacktestMatchDetail[] = [];
  const riskFactorCounts: Record<RiskFactor, number> = {
    "urgent-keyword": 0,
    "one-off-sender": 0,
    "first-seen-sender": 0,
  };
  const touchedSenders = new Set<string>();
  let riskSum = 0;

  for (const ev of events) {
    const input = {
      app: ev.app,
      sender: ev.sender,
      title: ev.title,
      ts: ev.ts,
      task: ev.task,
      burstSize: burstSizes.get(ev.id) ?? 1,
    };
    if (!ruleMatches(rule, input, now)) {
      continue;
    }

    const suppressed = suppressive;
    const riskFactors: RiskFactor[] = [];

    const lowerTitle = ev.title.toLowerCase();
    if (urgentKeywords.some((k) => k.length > 0 && lowerTitle.includes(k))) {
      riskFactors.push("urgent-keyword");
    }
    const senderKey = ev.sender.toLowerCase();
    if ((senderCounts.get(senderKey) ?? 0) === 1) {
      riskFactors.push("one-off-sender");
    }
    const firstTs = senderFirstTs.get(senderKey);
    if (firstTs !== undefined && now - firstTs <= firstSeenWindowDays * DAY_MS) {
      riskFactors.push("first-seen-sender");
    }

    let risk = 0;
    for (const factor of riskFactors) {
      risk += RISK_WEIGHTS[factor];
      if (suppressed) {
        riskFactorCounts[factor] += 1;
      }
    }
    risk = Math.min(1, risk);

    if (suppressed) {
      touchedSenders.add(senderKey);
      riskSum += risk;
    }

    matches.push({
      eventId: ev.id,
      ts: ev.ts,
      sender: ev.sender,
      title: ev.title,
      suppressed,
      riskFactors,
      risk,
    });
  }

  const suppressedCount = matches.filter((m) => m.suppressed).length;
  const riskScore = suppressedCount > 0 ? riskSum / suppressedCount : 0;

  return {
    ruleId: rule.id,
    now,
    totalEvents: events.length,
    matchedCount: matches.length,
    suppressedCount,
    distinctSenders: touchedSenders.size,
    riskScore,
    reviewThreshold,
    needsReview: suppressedCount > 0 && riskScore >= reviewThreshold,
    riskFactorCounts,
    matches,
  };
}