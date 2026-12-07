import { describe, expect, it } from "vitest";
import {
  DecisionLogStore,
  FixedClock,
  MemoryLogStorage,
  decideInterrupt,
  makeRule,
  type Decision,
  type DecisionDraft,
  type InterruptEvent,
  type Rule,
} from "@pingledger/core";

/**
 * Decision engine tests: allow/mute/defer/batch decisions with reasons,
 * the append-only decision log, and undo restoring the original decision.
 */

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
    ts: NOW,
    ...overrides,
  };
}

function rule(overrides: Partial<Rule> = {}): Rule {
  return makeRule({
    id: "rule-0001",
    name: "mute slack general",
    match: { app: "Slack", sender: "#general" },
    action: { type: "mute" },
    createdAt: NOW - 1000,
    ...overrides,
  });
}

function draft(eventId: string, overrides: Partial<DecisionDraft> = {}): DecisionDraft {
  return {
    eventId,
    action: "mute",
    reason: "rule \"mute slack general\" (rule-0001) matched — mute",
    ruleId: "rule-0001",
    ...overrides,
  };
}

describe("decideInterrupt", () => {
  it("mutes when a rule matches, with a reason naming the rule", () => {
    const event = ev();
    const decision = decideInterrupt(event, [rule()], { now: NOW });
    expect(decision.eventId).toBe(event.id);
    expect(decision.action).toBe("mute");
    expect(decision.ruleId).toBe("rule-0001");
    expect(decision.reason).toContain("mute slack general");
    expect(decision.reason).toContain("rule-0001");
  });

  it("allows by default when nothing matches, with an explanatory reason", () => {
    const event = ev({ app: "Mail", sender: "boss@corp" });
    const decision = decideInterrupt(event, [rule()], { now: NOW });
    expect(decision.action).toBe("allow");
    expect(decision.ruleId).toBeNull();
    expect(decision.reason).toContain("no rule matched");
  });

  it("maps defer and batch rule actions onto the decision", () => {
    const defer = decideInterrupt(ev(), [rule({ action: { type: "defer" } })], { now: NOW });
    expect(defer.action).toBe("defer");
    const batch = decideInterrupt(ev(), [rule({ action: { type: "batch" } })], { now: NOW });
    expect(batch.action).toBe("batch");
  });

  it("an allow rule produces an allow decision that names the rule", () => {
    const decision = decideInterrupt(ev(), [rule({ action: { type: "allow" } })], { now: NOW });
    expect(decision.action).toBe("allow");
    expect(decision.ruleId).toBe("rule-0001");
    expect(decision.reason).toContain("allow");
  });

  it("higher priority wins; expired rules never match", () => {
    const low = rule({ id: "rule-low", name: "low", priority: 1 });
    const high = rule({
      id: "rule-high",
      name: "high",
      priority: 10,
      action: { type: "defer" },
      createdAt: NOW - 500,
    });
    const decision = decideInterrupt(ev(), [low, high], { now: NOW });
    expect(decision.ruleId).toBe("rule-high");
    expect(decision.action).toBe("defer");

    const expired = rule({ expiresAt: NOW - 1 });
    const fallback = decideInterrupt(ev(), [expired], { now: NOW });
    expect(fallback.action).toBe("allow");
    expect(fallback.ruleId).toBeNull();
  });

  it("respects burstSize for minBurst matchers", () => {
    const bursty = rule({ match: { app: "Slack", minBurst: 3 }, action: { type: "batch" } });
    const quiet = decideInterrupt(ev(), [bursty], { now: NOW, burstSize: 2 });
    expect(quiet.action).toBe("allow");
    const storm = decideInterrupt(ev(), [bursty], { now: NOW, burstSize: 3 });
    expect(storm.action).toBe("batch");
  });
});

describe("DecisionLogStore record + replay", () => {
  it("records decisions with deterministic ids and clock timestamps", () => {
    const clock = new FixedClock(NOW);
    const store = new DecisionLogStore(new MemoryLogStorage(), clock);
    const d1 = store.record(draft("ev-1"));
    clock.advance(500);
    const d2 = store.record(draft("ev-2", { action: "defer", ruleId: null, reason: "manual" }));
    expect(d1.id).toBe("d1");
    expect(d1.ts).toBe(NOW);
    expect(d2.id).toBe("d2");
    expect(d2.ts).toBe(NOW + 500);
    expect(store.count()).toBe(2);
  });

  it("replays entries and computes the current decision per event", () => {
    const clock = new FixedClock(NOW);
    const store = new DecisionLogStore(new MemoryLogStorage(), clock);
    store.record(draft("ev-1"));
    store.record(draft("ev-2", { action: "batch" }));
    const { entries, corrupt, current } = store.replay();
    expect(corrupt).toEqual([]);
    expect(entries).toHaveLength(2);
    expect(entries[0]?.kind).toBe("decide");
    expect(current.get("ev-1")?.action).toBe("mute");
    expect(current.get("ev-2")?.action).toBe("batch");
    expect(store.currentDecision("ev-1")?.id).toBe("d1");
    expect(store.currentDecision("ev-3")).toBeNull();
  });

  it("a later decision for the same event supersedes the earlier one", () => {
    const clock = new FixedClock(NOW);
    const store = new DecisionLogStore(new MemoryLogStorage(), clock);
    store.record(draft("ev-1"));
    store.record(draft("ev-1", { action: "defer", ruleId: null, reason: "tightened" }));
    const current = store.currentDecision("ev-1");
    expect(current?.action).toBe("defer");
    expect(current?.reason).toBe("tightened");
  });

  it("recovers corrupt lines instead of failing", () => {
    const storage = new MemoryLogStorage();
    const clock = new FixedClock(NOW);
    const store = new DecisionLogStore(storage, clock);
    store.record(draft("ev-1"));
    storage.append("{not json}\n");
    const { entries, corrupt, current } = store.replay();
    expect(entries).toHaveLength(1);
    expect(corrupt).toHaveLength(1);
    expect(corrupt[0]?.line).toBe(2);
    expect(current.get("ev-1")?.id).toBe("d1");
  });
});

describe("DecisionLogStore undo", () => {
  it("undo removes the decision, reverting the event to allowed by default", () => {
    const clock = new FixedClock(NOW);
    const store = new DecisionLogStore(new MemoryLogStorage(), clock);
    const d = store.record(draft("ev-1"));
    expect(store.currentDecision("ev-1")).not.toBeNull();

    const undoEntry = store.undo(d.id);
    expect(undoEntry.kind).toBe("undo");
    expect(undoEntry.targetDecisionId).toBe(d.id);
    expect(store.currentDecision("ev-1")).toBeNull();
    // The log is append-only: the decide entry is still there.
    const { entries } = store.replay();
    expect(entries.map((e) => e.kind)).toEqual(["decide", "undo"]);
    expect(entries[0]?.id).toBe("d1");
  });

  it("undo restores the original decision when a later decision superseded it", () => {
    const clock = new FixedClock(NOW);
    const store = new DecisionLogStore(new MemoryLogStorage(), clock);
    const original = store.record(draft("ev-1"));
    const tightened = store.record(
      draft("ev-1", { action: "defer", ruleId: null, reason: "tightened" }),
    );
    expect(store.currentDecision("ev-1")?.id).toBe(tightened.id);

    // Undo the tightened decision: the original decision becomes current again.
    store.undo(tightened.id);
    const restored = store.currentDecision("ev-1");
    expect(restored).not.toBeNull();
    expect(restored?.id).toBe(original.id);
    expect(restored?.action).toBe("mute");
    expect(restored?.reason).toBe(original.reason);
  });

  it("undoing a non-current decision throws", () => {
    const clock = new FixedClock(NOW);
    const store = new DecisionLogStore(new MemoryLogStorage(), clock);
    const d1 = store.record(draft("ev-1"));
    store.record(draft("ev-1", { action: "defer", ruleId: null, reason: "tightened" }));
    expect(() => store.undo(d1.id)).toThrow(/no longer current/);
  });

  it("undoing an unknown decision id throws", () => {
    const clock = new FixedClock(NOW);
    const store = new DecisionLogStore(new MemoryLogStorage(), clock);
    expect(() => store.undo("d999")).toThrow(/no decision with id/);
  });

  it("undoing twice throws the second time", () => {
    const clock = new FixedClock(NOW);
    const store = new DecisionLogStore(new MemoryLogStorage(), clock);
    const d = store.record(draft("ev-1"));
    store.undo(d.id);
    expect(() => store.undo(d.id)).toThrow(/no longer current/);
  });

  it("re-deciding after undo works and keeps ids monotonic", () => {
    const clock = new FixedClock(NOW);
    const store = new DecisionLogStore(new MemoryLogStorage(), clock);
    const d1 = store.record(draft("ev-1"));
    store.undo(d1.id);
    const d2 = store.record(draft("ev-1", { action: "batch", ruleId: "rule-0002", reason: "batched" }));
    expect(d2.id).toBe("d3"); // d1 decide, d2 undo, d3 decide
    const current: Decision | null = store.currentDecision("ev-1");
    expect(current?.id).toBe("d3");
    expect(current?.action).toBe("batch");
  });
});