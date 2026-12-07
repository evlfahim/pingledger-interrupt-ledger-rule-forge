import { describe, expect, it } from "vitest";
import {
  DecisionLogStore,
  FeedbackLogStore,
  JsonlLogStore,
  MemoryLogStorage,
  FixedClock,
  MAX_TIGHTENINGS,
  TIGHTENING_PRIORITY_BUMP,
  backtestRule,
  decideInterrupt,
  encodeFeedbackEntry,
  fingerprint,
  makeRule,
  markMissed,
  ruleMatches,
  thresholdDrift,
  tightenMatch,
  tightenRule,
  tighteningCount,
  validateFeedbackEntry,
  validateRule,
  type Decision,
  type InterruptEvent,
  type Rule,
  type RuleFile,
} from "@pingledger/core";

/**
 * "Missed it" feedback loop tests: marking a suppressed item important undoes
 * its decision, auto-tightens the offending rule (urgent titles excluded,
 * priority bumped), and reports threshold drift over time.
 */

// A fixed "now" well after all fixtures: 2025-01-10T12:00:00 local.
const NOW = new Date(2025, 0, 10, 12, 0, 0).getTime();

/** A ts at a given local hour on 2025-01-06 (inside the rule's window). */
function tsAt(hour: number, day = 6): number {
  return new Date(2025, 0, day, hour, 30, 0).getTime();
}

function makeEvent(
  id: string,
  ts: number,
  overrides: Partial<InterruptEvent> = {},
): InterruptEvent {
  return {
    id,
    schema: 1,
    ts,
    app: "Slack",
    sender: "#general",
    title: "3 new mentions",
    bodyHash: "e3b0c44298fc1c14",
    task: null,
    source: "fake",
    ...overrides,
  };
}

/** A broad rule: mute everything from #general before 10:00. */
function baseRule(): Rule {
  return makeRule({
    id: "rule-0001",
    name: "mute #general mornings",
    match: { app: "Slack", sender: "#general", timeWindow: { startHour: 0, endHour: 10 } },
    action: { type: "mute" },
    priority: 10,
    createdAt: tsAt(8, 5),
  });
}

/**
 * Wire a full scenario: log store, decision store, feedback store, one rule,
 * and a set of events. The log store stamps ts from the Clock, so after
 * appending the fixtures we rewrite the in-memory log text with the fixture
 * timestamps to keep time-window semantics testable.
 */
function setup(events: InterruptEvent[], rule: Rule) {
  const clock = new FixedClock(NOW);
  const storage = new MemoryLogStorage();
  const logStore = new JsonlLogStore(storage, clock);
  const decisionStore = new DecisionLogStore(new MemoryLogStorage(), clock);
  const feedbackStore = new FeedbackLogStore(new MemoryLogStorage(), clock);
  const ruleFile: RuleFile = { schema: 1, rules: [rule] };

  // Append the fixtures, then rewrite each line's ts to the fixture value.
  for (const ev of events) {
    logStore.append({
      app: ev.app,
      sender: ev.sender,
      title: ev.title,
      bodyHash: ev.bodyHash,
      task: ev.task,
      source: ev.source,
    });
  }
  const lines = storage.read().split("\n").filter((l) => l !== "");
  const rewritten = events
    .map((ev, i) => {
      const line = JSON.parse(lines[i] as string) as Record<string, unknown>;
      line["ts"] = ev.ts;
      return JSON.stringify(line);
    })
    .join("\n");
  const fresh = new MemoryLogStorage();
  fresh.append(rewritten + "\n");
  const logged = new JsonlLogStore(fresh, clock).replay().events;

  function decideAll(): Map<string, Decision> {
    for (const ev of logged) {
      const draft = decideInterrupt(ev, ruleFile.rules, { now: clock.now() });
      decisionStore.record(draft);
    }
    return decisionStore.replay().current;
  }

  function markMissedFor(eventId: string) {
    const current = decisionStore.replay().current;
    return markMissed(eventId, {
      events: logged,
      ruleFile,
      currentDecision: current.get(eventId) ?? null,
      undoDecision: (id) => decisionStore.undo(id),
      feedback: feedbackStore,
      backtestOptions: { now: clock.now() },
    });
  }

  return { clock, logStore, decisionStore, feedbackStore, ruleFile, logged, decideAll, markMissedFor };
}

describe("tightenMatch / tightenRule", () => {
  it("adds urgent keywords as title exclusions, preserving existing matchers", () => {
    const rule = baseRule();
    const tightened = tightenRule(rule, { now: NOW });
    expect(tightened).not.toBeNull();
    expect(tightened?.id).toBe("rule-0001-t1");
    expect(tightened?.priority).toBe(rule.priority + TIGHTENING_PRIORITY_BUMP);
    expect(tightened?.match.app).toBe("Slack");
    expect(tightened?.match.sender).toBe("#general");
    expect(tightened?.match.timeWindow).toEqual({ startHour: 0, endHour: 10 });
    expect(tightened?.match.excludeTitle).toContain("urgent");
    expect(tightened?.match.excludeTitle).toContain("deadline");
  });

  it("tightenMatch preserves existing exclusions and does not duplicate", () => {
    const match = tightenMatch({ sender: "x", excludeTitle: ["urgent"] }, ["urgent", "asap"]);
    expect(match.excludeTitle).toEqual(["urgent", "asap"]);
  });

  it("stops tightening after MAX_TIGHTENINGS", () => {
    let rule = baseRule();
    for (let i = 1; i <= MAX_TIGHTENINGS; i++) {
      const next = tightenRule(rule, { now: NOW });
      expect(next).not.toBeNull();
      rule = next as Rule;
    }
    expect(tighteningCount(rule.id)).toBe(MAX_TIGHTENINGS);
    expect(tightenRule(rule, { now: NOW })).toBeNull();
  });

  it("the tightened rule no longer matches urgent titles but still matches normal ones", () => {
    const rule = baseRule();
    const tightened = tightenRule(rule, { now: NOW }) as Rule;
    const normal = {
      app: "Slack",
      sender: "#general",
      title: "3 new mentions",
      ts: tsAt(9),
      task: null,
    };
    const urgent = { ...normal, title: "URGENT: deadline moved up" };
    expect(ruleMatches(tightened, normal, NOW)).toBe(true);
    expect(ruleMatches(tightened, urgent, NOW)).toBe(false);
    // The original rule still matches both.
    expect(ruleMatches(rule, normal, NOW)).toBe(true);
    expect(ruleMatches(rule, urgent, NOW)).toBe(true);
  });
});

describe("markMissed", () => {
  it("undoes the decision, tightens the rule, and reports drift", () => {
    const events = [
      makeEvent("e1", tsAt(9), { title: "3 new mentions" }),
      makeEvent("e2", tsAt(8), { title: "URGENT: deadline moved up" }),
      makeEvent("e3", tsAt(7), { title: "17 new mentions" }),
    ];
    const s = setup(events, baseRule());
    s.decideAll();

    // Both events were muted by the rule.
    expect(s.decisionStore.replay().current.get("e1")?.action).toBe("mute");
    expect(s.decisionStore.replay().current.get("e2")?.action).toBe("mute");

    const result = s.markMissedFor("e2");

    // The decision was undone: e2 is no longer suppressed.
    expect(s.decisionStore.currentDecision("e2")).toBeNull();
    expect(result.undoneDecision.action).toBe("mute");

    // The rule was re-forged: old id gone, tightened replacement present.
    expect(result.tightenedRule?.id).toBe("rule-0001-t1");
    expect(result.ruleFile.rules.map((r) => r.id)).toEqual(["rule-0001-t1"]);
    expect(result.tightenedRule?.priority).toBe(110);

    // Drift: the urgent event is no longer suppressed by the tightened rule,
    // so the average risk of suppressed events drops.
    expect(result.drift).not.toBeNull();
    expect(result.drift as number).toBeLessThan(0);
    expect(result.stillRisky).toBe(false);

    // The feedback log recorded exactly one entry with the drift numbers.
    const { entries } = s.feedbackStore.replay();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      id: "f1",
      eventId: "e2",
      decisionId: result.undoneDecision.id,
      ruleId: "rule-0001",
      tightenedTo: "rule-0001-t1",
      stillRisky: false,
    });
    expect(entries[0]?.riskBefore).not.toBeNull();
    expect(entries[0]?.riskAfter).not.toBeNull();
  });

  it("throws when the event was never suppressed or has no rule", () => {
    const events = [makeEvent("e1", tsAt(14), { title: "after hours" })];
    const s = setup(events, baseRule());
    s.decideAll(); // allowed by default (outside the time window)

    expect(() => s.markMissedFor("e1")).toThrow(/allowed, not suppressed/);
    expect(() => s.markMissedFor("e999")).toThrow(/no event with id/);
  });

  it("throws when the referenced rule no longer exists", () => {
    const events = [makeEvent("e1", tsAt(9))];
    const s = setup(events, baseRule());
    s.decideAll();
    // Simulate the rule being deleted from the file after the decision.
    const emptyFile: RuleFile = { schema: 1, rules: [] };
    const current = s.decisionStore.replay().current;
    expect(() =>
      markMissed("e1", {
        events: s.logged,
        ruleFile: emptyFile,
        currentDecision: current.get("e1") ?? null,
        undoDecision: (id) => s.decisionStore.undo(id),
        feedback: s.feedbackStore,
        backtestOptions: { now: NOW },
      }),
    ).toThrow(/no longer exists/);
  });

  it("tightening twice stacks suffixes and keeps bumping priority", () => {
    const events = [
      makeEvent("e1", tsAt(9), { title: "3 new mentions" }),
      makeEvent("e2", tsAt(8), { title: "URGENT: deadline moved up" }),
      makeEvent("e3", tsAt(7), { title: "URGENT: interview tomorrow" }),
    ];
    const s = setup(events, baseRule());
    s.decideAll();

    const first = s.markMissedFor("e2");
    expect(first.tightenedRule?.id).toBe("rule-0001-t1");

    // Re-decide with the tightened rule so e3 is suppressed by it.
    // (e3's title contains "interview", which the tightened rule excludes —
    // so it is allowed now; use a normal title for the second miss.)
    const e3 = s.logged.find((e) => e.id === "e3") as InterruptEvent;
    const draft = decideInterrupt(e3, first.ruleFile.rules, { now: NOW });
    expect(draft.action).toBe("allow"); // urgent title escaped the tightened rule
    s.decisionStore.record(draft);

    // A fresh normal ping from #general is still suppressed by the tightened
    // rule; mark it missed to trigger the second tightening.
    const e4 = makeEvent("e4", tsAt(6), { title: "9 new mentions" });
    const draft4 = decideInterrupt(e4, first.ruleFile.rules, { now: NOW });
    expect(draft4.action).toBe("mute");
    s.decisionStore.record(draft4);

    const second = markMissed("e4", {
      events: [...s.logged, e4],
      ruleFile: first.ruleFile,
      currentDecision: s.decisionStore.currentDecision("e4"),
      undoDecision: (id) => s.decisionStore.undo(id),
      feedback: s.feedbackStore,
      backtestOptions: { now: NOW },
    });
    expect(second.tightenedRule?.id).toBe("rule-0001-t1-t2");
    expect(second.tightenedRule?.priority).toBe(
      (first.tightenedRule as Rule).priority + TIGHTENING_PRIORITY_BUMP,
    );
    expect(s.feedbackStore.replay().entries).toHaveLength(2);
  });
});

describe("feedback log", () => {
  it("round-trips entries and recovers corrupt lines", () => {
    const clock = new FixedClock(NOW);
    const storage = new MemoryLogStorage();
    const store = new FeedbackLogStore(storage, clock);
    store.record({
      eventId: "e1",
      decisionId: "d1",
      ruleId: "rule-0001",
      tightenedTo: "rule-0001-t1",
      riskBefore: 0.6,
      riskAfter: 0.2,
      reviewThreshold: 0.5,
      stillRisky: false,
    });
    storage.append("{not json}\n");
    storage.append("\n");

    const replay = store.replay();
    expect(replay.entries).toHaveLength(1);
    expect(replay.entries[0]).toEqual({
      id: "f1",
      ts: NOW,
      eventId: "e1",
      decisionId: "d1",
      ruleId: "rule-0001",
      tightenedTo: "rule-0001-t1",
      riskBefore: 0.6,
      riskAfter: 0.2,
      reviewThreshold: 0.5,
      stillRisky: false,
    });
    expect(replay.corrupt).toHaveLength(2);
    expect(store.count()).toBe(1);

    // Encoding is stable and re-validates.
    const line = encodeFeedbackEntry(replay.entries[0] as never);
    expect(validateFeedbackEntry(JSON.parse(line))).toEqual(replay.entries[0]);
  });

  it("rejects invalid entries", () => {
    expect(() => validateFeedbackEntry({ id: "", ts: 0 })).toThrow(/id/);
    expect(() =>
      validateFeedbackEntry({
        id: "f1",
        ts: -1,
        eventId: "e1",
        decisionId: "d1",
        ruleId: "r1",
        tightenedTo: null,
        riskBefore: null,
        riskAfter: null,
        reviewThreshold: 0.5,
        stillRisky: false,
      }),
    ).toThrow(/ts/);
    expect(() =>
      validateFeedbackEntry({
        id: "f1",
        ts: 0,
        eventId: "e1",
        decisionId: "d1",
        ruleId: "r1",
        tightenedTo: null,
        riskBefore: 1.5,
        riskAfter: null,
        reviewThreshold: 0.5,
        stillRisky: false,
      }),
    ).toThrow(/riskBefore/);
  });
});

describe("thresholdDrift", () => {
  it("reports per-miss drift, the mean, and how many are still risky", () => {
    const clock = new FixedClock(NOW);
    const store = new FeedbackLogStore(new MemoryLogStorage(), clock);
    store.record({
      eventId: "e1",
      decisionId: "d1",
      ruleId: "r1",
      tightenedTo: "r1-t1",
      riskBefore: 0.8,
      riskAfter: 0.3,
      reviewThreshold: 0.5,
      stillRisky: false,
    });
    store.record({
      eventId: "e2",
      decisionId: "d2",
      ruleId: "r2",
      tightenedTo: "r2-t1",
      riskBefore: 0.7,
      riskAfter: 0.6,
      reviewThreshold: 0.5,
      stillRisky: true,
    });
    // An entry without measurable drift is skipped by the report.
    store.record({
      eventId: "e3",
      decisionId: "d3",
      ruleId: "r3",
      tightenedTo: null,
      riskBefore: null,
      riskAfter: null,
      reviewThreshold: 0.5,
      stillRisky: false,
    });

    const report = thresholdDrift(store.replay());
    expect(report.rows).toHaveLength(2);
    expect(report.rows[0]?.drift).toBeCloseTo(-0.5);
    expect(report.rows[1]?.drift).toBeCloseTo(-0.1);
    expect(report.rows[1]?.crossedThreshold).toBe(true);
    expect(report.meanDrift).toBeCloseTo(-0.3);
    expect(report.stillRiskyCount).toBe(1);
  });

  it("an empty log yields a zero report", () => {
    const report = thresholdDrift(new FeedbackLogStore(new MemoryLogStorage(), new FixedClock(NOW)).replay());
    expect(report.rows).toHaveLength(0);
    expect(report.meanDrift).toBe(0);
    expect(report.stillRiskyCount).toBe(0);
  });
});

describe("rule DSL: excludeTitle matcher", () => {
  it("validateRule accepts and normalizes excludeTitle", () => {
    const rule = validateRule({
      id: "r1",
      name: "n",
      match: { excludeTitle: ["urgent", "ASAP"] },
      action: { type: "mute" },
      priority: 0,
      createdAt: 0,
    });
    expect(rule.match.excludeTitle).toEqual(["urgent", "ASAP"]);
    expect(() =>
      validateRule({
        id: "r1",
        name: "n",
        match: { excludeTitle: [] },
        action: { type: "mute" },
        priority: 0,
        createdAt: 0,
      }),
    ).toThrow(/excludeTitle/);
  });

  it("excludeTitle is a case-insensitive substring exclusion", () => {
    const rule = makeRule({
      id: "r1",
      name: "n",
      match: { excludeTitle: ["urgent"] },
      action: { type: "mute" },
      createdAt: 0,
    });
    const input = {
      app: "Slack",
      sender: "x",
      title: "URGENT: fix now",
      ts: tsAt(9),
      task: null,
    };
    expect(ruleMatches(rule, input, NOW)).toBe(false);
    expect(ruleMatches(rule, { ...input, title: "weekly report" }, NOW)).toBe(true);
  });
});

describe("end-to-end: the tightened rule keeps working for future events", () => {
  it("after a miss, normal #general pings are still muted but urgent ones are not", () => {
    const events = [
      makeEvent("e1", tsAt(9), { title: "3 new mentions" }),
      makeEvent("e2", tsAt(8), { title: "URGENT: deadline moved up" }),
    ];
    const s = setup(events, baseRule());
    s.decideAll();
    const result = s.markMissedFor("e2");

    // A future normal ping matches the tightened rule; a future urgent one does not.
    const futureNormal = {
      app: "Slack",
      sender: "#general",
      title: "5 new mentions",
      ts: tsAt(9, 9),
      task: null,
    };
    const futureUrgent = { ...futureNormal, title: "URGENT: production down" };
    const tightened = result.tightenedRule as Rule;
    expect(ruleMatches(tightened, futureNormal, NOW)).toBe(true);
    expect(ruleMatches(tightened, futureUrgent, NOW)).toBe(false);

    // The backtest of the tightened rule suppresses fewer events than before.
    const before = backtestRule(baseRule(), s.logged, { now: NOW });
    const after = backtestRule(tightened, s.logged, { now: NOW });
    expect(after.suppressedCount).toBeLessThan(before.suppressedCount);
    // Sanity on normalization: counters collapse to one fingerprint.
    expect(fingerprint("3 new mentions")).toBe(fingerprint("17 new mentions"));
  });
});