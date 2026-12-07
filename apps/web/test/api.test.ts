/**
 * Step 12 check: the local same-origin HTTP API wiring the UI to the core.
 *
 * Drives the real node:http server (on an ephemeral port) with fetch, against
 * a LedgerService backed by in-memory log stores, and asserts every endpoint:
 * /events, /clusters, /propose, /backtest, /apply, /undo, /digest (plus
 * /decisions and /rules used by the UI).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  JsonlLogStore,
  DecisionLogStore,
  MemoryLogStorage,
  FixedClock,
  makeRule,
  RULE_SCHEMA_VERSION,
  type Rule,
  type RuleFile,
  type InterruptEvent,
  type Decision,
  type BacktestReport,
  type ClusterResult,
} from "@pingledger/core";
import {
  LedgerService,
  startServer,
  route,
  type RunningServer,
} from "../src/server.js";

// ---------------------------------------------------------------------------
// Fixtures: deterministic events + in-memory service.
// ---------------------------------------------------------------------------

const DAY = 24 * 60 * 60 * 1000;
const BASE = Date.UTC(2026, 11, 7, 8, 0, 0);

function seedEvents(store: JsonlLogStore): void {
  // The schema requires a non-empty bodyHash; hash the empty string like the CLI.
  const EMPTY_HASH =
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
  const mk = (app: string, sender: string, title: string, ts: number, task: string | null) =>
    store.append({ app, sender, title, bodyHash: EMPTY_HASH, task, source: "test" });
  // Slack #general mention storm (same fingerprint after normalization).
  for (let k = 0; k < 6; k++) {
    mk("Slack", "#general", `${k + 1} new mentions`, BASE + 60 * 60 * 1000 + k * 30 * 1000, null);
  }
  // Mail newsletters.
  for (let k = 0; k < 4; k++) {
    mk("Mail", "newsletter@example.com", `Weekly digest #${100 + k}`, BASE + 2 * 60 * 60 * 1000 + k * 10 * 60 * 1000, null);
  }
  // Two urgent one-offs (should raise the risk score above the 0.5 threshold).
  mk("PagerDuty", "oncall", "URGENT: production incident", BASE + 4 * 60 * 60 * 1000, null);
  mk("PagerDuty", "sre", "CRITICAL: database on fire", BASE + 4.5 * 60 * 60 * 1000, null);
  void DAY;
}

interface Harness {
  service: LedgerService;
  server: RunningServer;
  clock: FixedClock;
  rules: RuleFile;
}

async function startHarness(): Promise<Harness> {
  const clock = new FixedClock(BASE + 5 * 60 * 60 * 1000);
  const events = new JsonlLogStore(new MemoryLogStorage(), clock);
  const decisions = new DecisionLogStore(new MemoryLogStorage(), clock);
  seedEvents(events);
  const rules: RuleFile = { schema: RULE_SCHEMA_VERSION, rules: [] };
  const service = new LedgerService({
    events,
    decisions,
    clock,
    loadRules: () => rules,
    saveRules: (file) => {
      rules.rules = file.rules;
    },
  });
  const server = await startServer({ service, port: 0, host: "127.0.0.1" });
  return { service, server, clock, rules };
}

async function getJson<T>(url: string, path: string): Promise<T> {
  const res = await fetch(`${url}${path}`);
  expect(res.ok).toBe(true);
  return (await res.json()) as T;
}

async function postJson<T>(url: string, path: string, body: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(`${url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as T };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("LedgerService (pure routing)", () => {
  it("routes GET endpoints and 404s unknown ones", async () => {
    const { service } = await startHarness();
    const events = await route(service, "GET", "/events", {});
    expect(events.status).toBe(200);
    expect((events.body as InterruptEvent[]).length).toBe(12);

    const missing = await route(service, "GET", "/nope", {});
    expect(missing.status).toBe(404);

    const wrongMethod = await route(service, "PUT", "/events", {});
    expect(wrongMethod.status).toBe(405);
  });

  it("reports validation errors as 400", async () => {
    const { service } = await startHarness();
    const bad = await route(service, "POST", "/propose", { clusterKey: "nope", action: "mute" });
    expect(bad.status).toBe(400);
    expect((bad.body as { error: string }).error).toMatch(/no cluster/);
  });
});

describe("HTTP API (real server + fetch)", () => {
  let h: Harness;

  beforeAll(async () => {
    h = await startHarness();
  });

  afterAll(async () => {
    await h.server.close();
  });

  it("GET /events returns the whole log in order", async () => {
    const events = await getJson<InterruptEvent[]>(h.server.url, "/events");
    expect(events.length).toBe(12);
    expect(events[0]?.app).toBe("Slack");
    expect(events.map((e) => e.id)).toEqual(events.map((_, i) => `e${i + 1}`));
  });

  it("POST /events records a new interrupt", async () => {
    const res = await postJson<InterruptEvent>(h.server.url, "/events", {
      app: "Mail",
      sender: "boss@corp.example",
      title: "Do you have a minute?",
      task: "write Q3 report",
    });
    expect(res.status).toBe(201);
    expect(res.body.id).toBe("e13");
    expect(res.body.task).toBe("write Q3 report");
    expect(res.body.bodyHash).toMatch(/^[0-9a-f]{64}$/); // hashed empty body
  });

  it("GET /clusters returns cluster cards with bursts", async () => {
    const result = await getJson<ClusterResult>(h.server.url, "/clusters");
    expect(result.totalEvents).toBe(13);
    expect(result.clusters.length).toBeGreaterThanOrEqual(3);
    const slack = result.clusters.find((c) => c.app === "Slack" && c.sender === "#general");
    expect(slack).toBeDefined();
    expect(slack?.count).toBe(6);
    expect(slack?.bursts.length).toBeGreaterThanOrEqual(1);
  });

  it("POST /propose forges a backtested candidate without persisting it", async () => {
    const clusters = await getJson<ClusterResult>(h.server.url, "/clusters");
    const slack = clusters.clusters.find((c) => c.app === "Slack" && c.sender === "#general");
    expect(slack).toBeDefined();

    const res = await postJson<{ rule: Rule; report: BacktestReport }>(h.server.url, "/propose", {
      clusterKey: slack?.key,
      action: "defer",
    });
    expect(res.status).toBe(200);
    expect(res.body.rule.match.app).toBe("Slack");
    expect(res.body.rule.action.type).toBe("defer");
    expect(res.body.report.matchedCount).toBe(6);
    expect(res.body.report.suppressedCount).toBe(6);
    // The candidate is not persisted by propose.
    const rules = await getJson<RuleFile>(h.server.url, "/rules");
    expect(rules.rules.length).toBe(0);
  });

  it("POST /backtest replays a candidate rule against history", async () => {
    const rule = makeRule({
      id: "rule-9999",
      name: "candidate",
      match: { app: "Mail", sender: "newsletter@example.com" },
      action: { type: "mute" },
      createdAt: h.clock.now(),
    });
    const report = await route(h.service, "POST", "/backtest", { rule });
    expect(report.status).toBe(200);
    const r = report.body as BacktestReport;
    expect(r.matchedCount).toBe(4);
    expect(r.suppressedCount).toBe(4);
    expect(r.distinctSenders).toBe(1);
    expect(r.riskScore).toBeGreaterThanOrEqual(0);
  });

  it("POST /apply refuses high-risk rules unless forced, then records decisions", async () => {
    // A rule that matches only the two urgent one-off senders → every matched
    // event fires urgent-keyword + one-off-sender + first-seen-sender, so the
    // risk score is 1.0 and the rule must be refused without force.
    const risky = makeRule({
      id: "rule-0001",
      name: "mute pagerduty",
      match: { app: "PagerDuty" },
      action: { type: "mute" },
      createdAt: h.clock.now(),
    });
    const refused = await postJson<{ applied: boolean; reason?: string }>(h.server.url, "/apply", {
      rule: risky,
    });
    expect(refused.status).toBe(200);
    expect(refused.body.applied).toBe(false);
    expect(refused.body.reason).toMatch(/risk/);

    // Force applies it and records one decision per suppressed event.
    const forced = await postJson<{ applied: boolean; recorded: number }>(h.server.url, "/apply", {
      rule: risky,
      force: true,
    });
    expect(forced.body.applied).toBe(true);
    // The rule matches only the two PagerDuty events, so exactly those get
    // suppression decisions under the applied rule set.
    expect(forced.body.recorded).toBe(2);

    // The rule is persisted and decisions are visible.
    const rules = await getJson<RuleFile>(h.server.url, "/rules");
    expect(rules.rules.map((r) => r.id)).toContain("rule-0001");
    const decisions = await getJson<Decision[]>(h.server.url, "/decisions");
    expect(decisions.length).toBe(2);
    expect(decisions.every((d) => d.action === "mute")).toBe(true);
  });

  it("POST /undo reverses a decision", async () => {
    const decisions = await getJson<Decision[]>(h.server.url, "/decisions");
    const target = decisions[0];
    expect(target).toBeDefined();

    const res = await postJson<{ ok: boolean; entryId: string }>(h.server.url, "/undo", {
      decisionId: target?.id,
    });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);

    const after = await getJson<Decision[]>(h.server.url, "/decisions");
    expect(after.length).toBe(1);
    expect(after.some((d) => d.id === target?.id)).toBe(false);

    // Undoing again fails cleanly.
    const again = await postJson<{ error: string }>(h.server.url, "/undo", {
      decisionId: target?.id,
    });
    expect(again.status).toBe(400);
    expect(again.body.error).toMatch(/no longer current/);
  });

  it("GET /digest returns deferred items grouped by cluster (md + csv)", async () => {
    // Defer the Slack cluster, apply it, then read the digest.
    const clusters = await getJson<ClusterResult>(h.server.url, "/clusters");
    const slack = clusters.clusters.find((c) => c.app === "Slack" && c.sender === "#general");
    const proposed = await postJson<{ rule: Rule }>(h.server.url, "/propose", {
      clusterKey: slack?.key,
      action: "defer",
    });
    const applied = await postJson<{ applied: boolean }>(h.server.url, "/apply", {
      rule: proposed.body.rule,
      force: true,
    });
    expect(applied.body.applied).toBe(true);

    const digest = await getJson<{
      items: { event: InterruptEvent; decision: Decision }[];
      markdown: string;
      csv: string;
    }>(h.server.url, "/digest");
    expect(digest.items.length).toBe(6);
    expect(digest.items.every((i) => i.decision.action === "defer")).toBe(true);
    expect(digest.markdown).toContain("# PingLedger digest");
    expect(digest.markdown).toContain("Slack / #general");
    expect(digest.csv).toContain("ts,id,app,sender,title,task");
    expect(digest.csv).toContain("Slack");
  });

  it("POST /digest honors the format flag", async () => {
    const res = await postJson<{ csv: string; markdown: string }>(h.server.url, "/digest", {
      format: "csv",
    });
    expect(res.status).toBe(200);
    expect(res.body.csv).toContain("ts,id,app,sender,title,task");
  });

  it("rejects malformed JSON bodies with 400", async () => {
    const res = await fetch(`${h.server.url}/propose`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/not valid JSON/);
  });
});