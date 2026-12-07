import { describe, expect, it } from "vitest";
import {
  DEFAULT_REVIEW_THRESHOLD,
  RISK_WEIGHTS,
  backtestRule,
  makeRule,
  type InterruptEvent,
  type Rule,
} from "@pingledger/core";

/**
 * Backtester tests: suppressed count, distinct senders, risk score magnitude,
 * review threshold triggering, allow-rule semantics, expiry, and minBurst
 * matching via derived burst sizes.
 */

const DAY = 24 * 60 * 60 * 1000;
// Fixed "now": 2025-01-10T12:00:00 local.
const NOW = new Date(2025, 0, 10, 12, 0, 0).getTime();

let seq = 0;
function ev(overrides: Partial<InterruptEvent> = {}): InterruptEvent {
  seq += 1;
  return {
    id: `ev-${seq}`,
    schema: 1,
    app: "Slack",
    sender: "#general",
    title: "3 new mentions",
    bodyHash: "",
    task: null,
    source: "test",
    ts: NOW - 20 * DAY,
    ...overrides,
  };
}

function rule(overrides: Partial<Rule> = {}): Rule {
  return makeRule({
    id: "rule-0001",
    name: "candidate",
    match: { app: "Slack" },
    action: { type: "mute" },
    createdAt: NOW - 10 * DAY,
    ...overrides,
  });
}

describe("backtestRule basics", () => {
  it("counts suppressed events and distinct senders", () => {
    const events = [
      ev({ sender: "#general" }),
      ev({ sender: "#general" }),
      ev({ sender: "#random" }),
      ev({ app: "Mail", sender: "boss@corp" }), // does not match app: Slack
    ];
    const report = backtestRule(rule(), events, { now: NOW });
    expect(report.totalEvents).toBe(4);
    expect(report.matchedCount).toBe(3);
    expect(report.suppressedCount).toBe(3);
    expect(report.distinctSenders).toBe(2);
    expect(report.ruleId).toBe("rule-0001");
    expect(report.now).toBe(NOW);
  });

  it("returns an empty report for empty history", () => {
    const report = backtestRule(rule(), [], { now: NOW });
    expect(report.totalEvents).toBe(0);
    expect(report.matchedCount).toBe(0);
    expect(report.suppressedCount).toBe(0);
    expect(report.distinctSenders).toBe(0);
    expect(report.riskScore).toBe(0);
    expect(report.needsReview).toBe(false);
    expect(report.matches).toEqual([]);
  });

  it("an allow rule matches but suppresses nothing", () => {
    const events = [ev(), ev()];
    const report = backtestRule(
      rule({ action: { type: "allow" } }),
      events,
      { now: NOW },
    );
    expect(report.matchedCount).toBe(2);
    expect(report.suppressedCount).toBe(0);
    expect(report.distinctSenders).toBe(0);
    expect(report.riskScore).toBe(0);
    expect(report.needsReview).toBe(false);
    expect(report.matches.every((m) => !m.suppressed)).toBe(true);
  });

  it("expired rules suppress nothing", () => {
    const events = [ev()];
    const report = backtestRule(
      rule({ expiresAt: NOW - DAY }),
      events,
      { now: NOW },
    );
    expect(report.matchedCount).toBe(0);
    expect(report.suppressedCount).toBe(0);
  });
});

describe("backtestRule risk score", () => {
  it("scores a plain recurring sender low and never flags review", () => {
    // #general seen many times, all older than the first-seen window.
    const events = Array.from({ length: 10 }, () =>
      ev({ sender: "#general", ts: NOW - 20 * DAY }),
    );
    const report = backtestRule(rule(), events, { now: NOW });
    expect(report.suppressedCount).toBe(10);
    expect(report.riskScore).toBe(0);
    expect(report.needsReview).toBe(false);
    expect(report.riskFactorCounts["urgent-keyword"]).toBe(0);
    expect(report.riskFactorCounts["one-off-sender"]).toBe(0);
    expect(report.riskFactorCounts["first-seen-sender"]).toBe(0);
  });

  it("urgent keyword fires the urgent-keyword factor and raises risk", () => {
    const events = [
      ev({ sender: "#general", title: "URGENT: server on fire" }),
      ev({ sender: "#general", title: "3 new mentions" }),
    ];
    const report = backtestRule(rule(), events, { now: NOW });
    const urgentMatch = report.matches.find((m) => m.title.includes("URGENT"));
    expect(urgentMatch?.riskFactors).toContain("urgent-keyword");
    expect(urgentMatch?.risk).toBeCloseTo(RISK_WEIGHTS["urgent-keyword"]);
    // Average over 2 suppressed events: 0.5 / 2 = 0.25.
    expect(report.riskScore).toBeCloseTo(0.25);
    expect(report.riskFactorCounts["urgent-keyword"]).toBe(1);
    expect(report.needsReview).toBe(false); // 0.25 < 0.5
  });

  it("one-off senders fire the one-off-sender factor", () => {
    const events = [
      ev({ sender: "#general" }),
      ev({ sender: "#general" }),
      ev({ sender: "new-person", ts: NOW - 20 * DAY }), // seen once, not recent
    ];
    const report = backtestRule(rule(), events, { now: NOW });
    const oneOff = report.matches.find((m) => m.sender === "new-person");
    expect(oneOff?.riskFactors).toContain("one-off-sender");
    expect(oneOff?.risk).toBeCloseTo(RISK_WEIGHTS["one-off-sender"]);
    expect(report.riskFactorCounts["one-off-sender"]).toBe(1);
  });

  it("recently first-seen senders fire the first-seen-sender factor", () => {
    const events = [
      ev({ sender: "#general", ts: NOW - 20 * DAY }),
      ev({ sender: "fresh-person", ts: NOW - 2 * DAY }), // first seen 2 days ago
    ];
    const report = backtestRule(rule(), events, { now: NOW });
    const fresh = report.matches.find((m) => m.sender === "fresh-person");
    expect(fresh?.riskFactors).toContain("first-seen-sender");
    expect(report.riskFactorCounts["first-seen-sender"]).toBe(1);
  });

  it("risk is capped at 1 and averages across suppressed events", () => {
    // One event with all three factors, one clean event.
    const events = [
      ev({
        sender: "brand-new",
        title: "URGENT deadline interview",
        ts: NOW - 1 * DAY,
      }),
      ev({ sender: "#general", ts: NOW - 30 * DAY }),
    ];
    // #general is a one-off in this fixture too, so its risk is 0.3.
    const report = backtestRule(rule(), events, { now: NOW });
    const risky = report.matches.find((m) => m.sender === "brand-new");
    expect(risky?.riskFactors).toHaveLength(3);
    expect(risky?.risk).toBe(1); // 0.5 + 0.3 + 0.2 capped at 1
    expect(report.riskScore).toBeCloseTo(0.65); // (1 + 0.3) / 2
  });
});

describe("backtestRule review threshold", () => {
  it("flags needsReview when riskScore reaches the default threshold", () => {
    // Every suppressed event is urgent -> riskScore = 0.5 = threshold.
    const events = [
      ev({ title: "URGENT: fix this" }),
      ev({ title: "deadline moved up" }),
    ];
    const report = backtestRule(rule(), events, { now: NOW });
    expect(report.riskScore).toBeCloseTo(DEFAULT_REVIEW_THRESHOLD);
    expect(report.reviewThreshold).toBe(DEFAULT_REVIEW_THRESHOLD);
    expect(report.needsReview).toBe(true);
  });

  it("a custom threshold changes when review is required", () => {
    const events = [ev({ title: "URGENT: fix this" }), ev()];
    const low = backtestRule(rule(), events, { now: NOW, reviewThreshold: 0.1 });
    expect(low.riskScore).toBeCloseTo(0.25);
    expect(low.needsReview).toBe(true);
    const high = backtestRule(rule(), events, { now: NOW, reviewThreshold: 0.9 });
    expect(high.needsReview).toBe(false);
  });

  it("needsReview is false when nothing is suppressed even at threshold 0", () => {
    const events = [ev({ title: "URGENT: fix this" })];
    const report = backtestRule(
      rule({ action: { type: "allow" } }),
      events,
      { now: NOW, reviewThreshold: 0 },
    );
    expect(report.needsReview).toBe(false);
  });
});

describe("backtestRule burst semantics", () => {
  it("minBurst matchers see burst sizes derived from the clusterer", () => {
    // 5 events within a 5-minute window = one burst of 5.
    const base = NOW - 3 * DAY;
    const events = Array.from({ length: 5 }, (_, i) =>
      ev({ sender: "#general", ts: base + i * 30 * 1000 }),
    );
    const burstRule = rule({ match: { app: "Slack", minBurst: 5 } });
    const report = backtestRule(burstRule, events, { now: NOW });
    expect(report.matchedCount).toBe(5);
    expect(report.suppressedCount).toBe(5);

    // A burst of 6 is required: nothing matches.
    const strictRule = rule({ match: { app: "Slack", minBurst: 6 } });
    const strictReport = backtestRule(strictRule, events, { now: NOW });
    expect(strictReport.matchedCount).toBe(0);
  });
});