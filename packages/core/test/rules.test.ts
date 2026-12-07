import { describe, expect, it } from "vitest";
import {
  DEFAULT_DIGEST_AT,
  RULE_SCHEMA_VERSION,
  fingerprint,
  findMatchingRule,
  hourInWindow,
  isExpired,
  makeRule,
  parseRuleFile,
  ruleMatches,
  serializeRuleFile,
  sortRules,
  validateRule,
  validateRuleFile,
  type Rule,
  type RuleInput,
} from "@pingledger/core";

/**
 * Rule DSL tests: schema validation, priority ordering, expiry, and
 * serialize round-trip.
 */

const HOUR = 60 * 60 * 1000;
// A fixed "now" well after all fixtures: 2025-01-01T12:00:00 local.
const NOW = new Date(2025, 0, 1, 12, 0, 0).getTime();

/** A ts at a given local hour on 2025-01-01. */
function tsAtHour(hour: number): number {
  return new Date(2025, 0, 1, hour, 30, 0).getTime();
}

function baseRule(overrides: Partial<Rule> = {}): Rule {
  return makeRule({
    id: "rule-0001",
    name: "base",
    match: {},
    action: { type: "mute" },
    createdAt: 1000,
    ...overrides,
  });
}

function baseInput(overrides: Partial<RuleInput> = {}): RuleInput {
  return {
    app: "Slack",
    sender: "#general",
    title: "3 new mentions",
    ts: tsAtHour(9),
    task: null,
    ...overrides,
  };
}

describe("rule schema validation", () => {
  it("accepts a minimal valid rule and fills defaults", () => {
    const rule = validateRule({
      id: "r1",
      name: "mute slack",
      match: { app: "Slack" },
      action: { type: "mute" },
      priority: 5,
      createdAt: 0,
    });
    expect(rule.expiresAt).toBeNull();
    expect(rule.action.type).toBe("mute");
  });

  it("accepts every action type", () => {
    for (const type of ["mute", "defer", "batch", "badge-only", "allow"]) {
      const rule = validateRule({
        id: "r",
        name: "n",
        match: {},
        action: { type },
        priority: 0,
        createdAt: 0,
      });
      expect(rule.action.type).toBe(type);
    }
  });

  it("rejects bad action types, ids, priorities and matchers", () => {
    expect(() =>
      validateRule({ id: "r", name: "n", match: {}, action: { type: "explode" }, priority: 0, createdAt: 0 }),
    ).toThrow(/action\.type/);
    expect(() =>
      validateRule({ id: "", name: "n", match: {}, action: { type: "mute" }, priority: 0, createdAt: 0 }),
    ).toThrow(/id/);
    expect(() =>
      validateRule({ id: "r", name: "n", match: {}, action: { type: "mute" }, priority: "high", createdAt: 0 }),
    ).toThrow(/priority/);
    expect(() =>
      validateRule({ id: "r", name: "n", match: { app: 42 }, action: { type: "mute" }, priority: 0, createdAt: 0 }),
    ).toThrow(/match\.app/);
    expect(() =>
      validateRule({
        id: "r",
        name: "n",
        match: { timeWindow: { startHour: 24, endHour: 3 } },
        action: { type: "mute" },
        priority: 0,
        createdAt: 0,
      }),
    ).toThrow(/timeWindow/);
    expect(() =>
      validateRule({
        id: "r",
        name: "n",
        match: { minBurst: 0 },
        action: { type: "mute" },
        priority: 0,
        createdAt: 0,
      }),
    ).toThrow(/minBurst/);
    expect(() =>
      validateRule({
        id: "r",
        name: "n",
        match: {},
        action: { type: "defer", digestAt: [25] },
        priority: 0,
        createdAt: 0,
      }),
    ).toThrow(/digestAt/);
  });

  it("validates rule files and rejects duplicate ids and bad schema versions", () => {
    const file = {
      schema: RULE_SCHEMA_VERSION,
      rules: [
        { id: "a", name: "a", match: {}, action: { type: "mute" }, priority: 1, createdAt: 0 },
        { id: "b", name: "b", match: {}, action: { type: "allow" }, priority: 2, createdAt: 0 },
      ],
    };
    expect(validateRuleFile(file).rules).toHaveLength(2);
    expect(() =>
      validateRuleFile({ ...file, schema: 99 }),
    ).toThrow(/schema/);
    expect(() =>
      validateRuleFile({ ...file, rules: [file.rules[0], file.rules[0]] }),
    ).toThrow(/duplicate rule id/);
  });
});

describe("priority ordering", () => {
  it("sorts by priority desc, then createdAt asc, then id asc", () => {
    const rules = [
      baseRule({ id: "c", priority: 10, createdAt: 50 }),
      baseRule({ id: "a", priority: 20, createdAt: 99 }),
      baseRule({ id: "b", priority: 10, createdAt: 100 }),
      baseRule({ id: "d", priority: 10, createdAt: 50 }),
    ];
    expect(sortRules(rules).map((r) => r.id)).toEqual(["a", "c", "d", "b"]);
  });

  it("findMatchingRule returns the highest-priority match, not the first in list order", () => {
    const allowAll = baseRule({ id: "allow-all", name: "allow all", action: { type: "allow" }, priority: 1 });
    const muteSlack = baseRule({ id: "mute-slack", name: "mute slack", match: { app: "Slack" }, priority: 10 });
    const rules = [allowAll, muteSlack]; // allow-all listed first but lower priority
    const match = findMatchingRule(rules, baseInput(), NOW);
    expect(match?.id).toBe("mute-slack");
  });

  it("returns null when nothing matches", () => {
    const rules = [baseRule({ match: { app: "Zoom" } })];
    expect(findMatchingRule(rules, baseInput(), NOW)).toBeNull();
  });
});

describe("expiry", () => {
  it("isExpired flips exactly at expiresAt", () => {
    const rule = baseRule({ expiresAt: 5000 });
    expect(isExpired(rule, 4999)).toBe(false);
    expect(isExpired(rule, 5000)).toBe(true);
    expect(isExpired(baseRule({ expiresAt: null }), Number.MAX_SAFE_INTEGER)).toBe(false);
  });

  it("expired rules never match, even when everything else matches", () => {
    const rule = baseRule({ expiresAt: tsAtHour(8) });
    expect(ruleMatches(rule, baseInput(), NOW)).toBe(false);
    // Same rule with a future expiry matches.
    const future = baseRule({ expiresAt: tsAtHour(23) });
    expect(ruleMatches(future, baseInput(), NOW)).toBe(true);
  });

  it("findMatchingRule skips expired rules and falls through", () => {
    const expired = baseRule({ id: "exp", priority: 10, expiresAt: 1 });
    const live = baseRule({ id: "live", priority: 5, action: { type: "batch" } });
    expect(findMatchingRule([expired, live], baseInput(), NOW)?.id).toBe("live");
  });
});

describe("matcher semantics", () => {
  it("matches app/sender case-insensitively and titleRegex as substring", () => {
    const rule = baseRule({
      match: { app: "slack", sender: "#GENERAL", titleRegex: "new mentions" },
    });
    expect(ruleMatches(rule, baseInput(), NOW)).toBe(true);
    expect(ruleMatches(rule, baseInput({ app: "Zoom" }), NOW)).toBe(false);
    expect(ruleMatches(rule, baseInput({ title: "standup soon" }), NOW)).toBe(false);
  });

  it("fingerprint matcher uses the normalization pipeline", () => {
    // "3 new mentions" and "17 new mentions" share a fingerprint.
    const fp = fingerprint("3 new mentions");
    const rule = baseRule({ match: { fingerprint: fp } });
    expect(ruleMatches(rule, baseInput({ title: "17 new mentions" }), NOW)).toBe(true);
    expect(ruleMatches(rule, baseInput({ title: "meeting moved" }), NOW)).toBe(false);
  });

  it("timeWindow matches local hours and wraps past midnight", () => {
    const morning = baseRule({ match: { timeWindow: { startHour: 0, endHour: 10 } } });
    expect(ruleMatches(morning, baseInput({ ts: tsAtHour(9) }), NOW)).toBe(true);
    expect(ruleMatches(morning, baseInput({ ts: tsAtHour(11) }), NOW)).toBe(false);

    const night = baseRule({ match: { timeWindow: { startHour: 22, endHour: 6 } } });
    expect(ruleMatches(night, baseInput({ ts: tsAtHour(23) }), NOW)).toBe(true);
    expect(ruleMatches(night, baseInput({ ts: tsAtHour(2) }), NOW)).toBe(true);
    expect(ruleMatches(night, baseInput({ ts: tsAtHour(12) }), NOW)).toBe(false);
  });

  it("hourInWindow handles normal and wrapping windows", () => {
    expect(hourInWindow(9, { startHour: 0, endHour: 10 })).toBe(true);
    expect(hourInWindow(10, { startHour: 0, endHour: 10 })).toBe(true);
    expect(hourInWindow(11, { startHour: 0, endHour: 10 })).toBe(false);
    expect(hourInWindow(23, { startHour: 22, endHour: 6 })).toBe(true);
    expect(hourInWindow(6, { startHour: 22, endHour: 6 })).toBe(true);
    expect(hourInWindow(7, { startHour: 22, endHour: 6 })).toBe(false);
  });

  it("task matcher distinguishes null, string and absent", () => {
    const noTask = baseRule({ match: { task: null } });
    expect(ruleMatches(noTask, baseInput({ task: null }), NOW)).toBe(true);
    expect(ruleMatches(noTask, baseInput({ task: "write report" }), NOW)).toBe(false);

    const onTask = baseRule({ match: { task: "write Q3 report" } });
    expect(ruleMatches(onTask, baseInput({ task: "WRITE Q3 REPORT" }), NOW)).toBe(true);
    expect(ruleMatches(onTask, baseInput({ task: null }), NOW)).toBe(false);

    const anyTask = baseRule({}); // task matcher absent
    expect(ruleMatches(anyTask, baseInput({ task: "anything" }), NOW)).toBe(true);
    expect(ruleMatches(anyTask, baseInput({ task: null }), NOW)).toBe(true);
  });

  it("minBurst only matches bursty events", () => {
    const rule = baseRule({ match: { minBurst: 3 } });
    expect(ruleMatches(rule, baseInput({ burstSize: 5 }), NOW)).toBe(true);
    expect(ruleMatches(rule, baseInput({ burstSize: 2 }), NOW)).toBe(false);
    expect(ruleMatches(rule, baseInput(), NOW)).toBe(false); // burstSize defaults to 1
  });
});

describe("serialize round-trip", () => {
  it("parse -> serialize -> parse yields identical rules", () => {
    const file = {
      schema: RULE_SCHEMA_VERSION,
      rules: [
        {
          id: "rule-b",
          name: "digest slack mornings",
          match: {
            app: "Slack",
            sender: "#general",
            titleRegex: "mentions",
            timeWindow: { startHour: 0, endHour: 10 },
            task: null,
            minBurst: 3,
          },
          action: { type: "defer", digestAt: [16, 10, 13] },
          priority: 10,
          createdAt: 1735689600000,
          expiresAt: 1767225600000,
        },
        {
          id: "rule-a",
          name: "allow boss",
          match: { sender: "boss@corp.example" },
          action: { type: "allow" },
          priority: 100,
          createdAt: 1735600000000,
          expiresAt: null,
        },
      ],
    };
    const json = JSON.stringify(file);
    const parsed = parseRuleFile(json);
    const serialized = serializeRuleFile(parsed);
    const reparsed = parseRuleFile(serialized);
    // Round-trip is stable: re-serializing the reparsed file is byte-identical,
    // and the reparsed file equals the parsed file sorted into evaluation order.
    expect(serializeRuleFile(reparsed)).toBe(serialized);
    expect(reparsed).toEqual({ schema: RULE_SCHEMA_VERSION, rules: sortRules(parsed.rules) });
    // digestAt is normalized (sorted) on validation.
    // digestAt is normalized (sorted) on validation.
    expect(parsed.rules.find((r) => r.id === "rule-b")?.action.digestAt).toEqual([10, 13, 16]);
    // Serialization sorts by priority: rule-a (100) before rule-b (10).
    expect(reparsed.rules.map((r) => r.id)).toEqual(["rule-a", "rule-b"]);
  });

  it("round-trips an empty rule file", () => {
    const json = serializeRuleFile({ schema: RULE_SCHEMA_VERSION, rules: [] });
    expect(parseRuleFile(json)).toEqual({ schema: RULE_SCHEMA_VERSION, rules: [] });
  });
});