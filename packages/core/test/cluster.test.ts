import { describe, expect, it } from "vitest";
import {
  clusterEvents,
  fingerprint,
  hourOfDay,
  type Cluster,
  type ClusterResult,
  type InterruptEvent,
  SCHEMA_VERSION,
} from "@pingledger/core";

/**
 * Seeded 500-event fixture.
 *
 * A tiny deterministic LCG (same constants as glibc rand) generates the whole
 * fixture so the test is reproducible without committing 500 lines of JSON.
 *
 * Shape of the fixture:
 *   - 3 apps x 2 senders = 6 app/sender pairs.
 *   - Each pair has 2 title templates; counter variants ("3 new mentions",
 *     "17 new mentions", ...) share one fingerprint per template.
 *   - Events are spread across 3 local hours (9, 12, 17) so hour bucketing
 *     splits each (app, sender, fingerprint) into up to 3 clusters.
 *   - A deterministic burst storm: 12 events of one cluster arrive 30s apart
 *     (well inside the 5-minute burst window) -> exactly one burst of 12.
 *   - A deterministic gap: 2 events of another cluster arrive 10 minutes apart
 *     (outside the window) -> two separate bursts.
 */

const HOUR = 60 * 60 * 1000;
const MIN = 60 * 1000;

/** Deterministic LCG: next() in [0, 1). */
function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    // Numerical Recipes LCG constants.
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

interface Template {
  app: string;
  sender: string;
  /** Title variants; all share one fingerprint after normalization. */
  variants: string[];
}

const TEMPLATES: Template[] = [
  { app: "Slack", sender: "#general", variants: ["%n new mentions", "✅ %n new mentions"] },
  { app: "Slack", sender: "#random", variants: ["%n new replies"] },
  { app: "Mail", sender: "boss@corp.example", variants: ["Re: Q3 report (%n)"] },
  { app: "Mail", sender: "news@corp.example", variants: ["%n unread messages"] },
  { app: "Calendar", sender: "calendar-bot", variants: ["Meeting in %n minutes"] },
  { app: "GitHub", sender: "ci-bot", variants: ["Build %s"] },
];

/** Base timestamp: a fixed local-time day at 00:00 local. */
const DAY_START = new Date(2024, 2, 15, 0, 0, 0, 0).getTime();
const HOURS = [9, 12, 17];

function fillTemplate(t: Template, v: string, ts: number, id: string): InterruptEvent {
  return {
    id,
    schema: SCHEMA_VERSION,
    ts,
    app: t.app,
    sender: t.sender,
    title: v,
    bodyHash: "",
    task: null,
    source: "fixture",
  };
}

/** Build the seeded 500-event fixture. */
function buildFixture(): InterruptEvent[] {
  const rng = makeRng(42);
  const events: InterruptEvent[] = [];
  let id = 0;
  const nextId = () => `e${++id}`;

  // 1) 480 background events: 80 per template, random hour + random variant.
  for (const t of TEMPLATES) {
    for (let i = 0; i < 80; i++) {
      const hour = HOURS[Math.floor(rng() * HOURS.length)] as number;
      const variant = t.variants[Math.floor(rng() * t.variants.length)] as string;
      const minute = Math.floor(rng() * 60);
      const second = Math.floor(rng() * 60);
      const ts = DAY_START + hour * HOUR + minute * MIN + second * 1000;
      const title = variant
        .replace("%n", String(1 + Math.floor(rng() * 50)))
        .replace("%s", rng() < 0.5 ? "passed" : "failed");
      events.push(fillTemplate(t, title, ts, nextId()));
    }
  }

  // 2) Burst storm: 12 events of Slack/#general "new mentions" at 10:00,
  //    30 seconds apart -> one burst of 12.
  const stormTemplate = TEMPLATES[0] as Template;
  const stormStart = DAY_START + 10 * HOUR;
  for (let i = 0; i < 12; i++) {
    events.push(
      fillTemplate(stormTemplate, `${i + 1} new mentions`, stormStart + i * 30 * 1000, nextId()),
    );
  }

  // 3) Gap pair: 2 events of Mail/news "unread messages" at 14:00 and 14:10
  //    -> two separate bursts (gap > 5-minute window).
  const gapTemplate = TEMPLATES[3] as Template;
  events.push(fillTemplate(gapTemplate, "5 unread messages", DAY_START + 14 * HOUR, nextId()));
  events.push(fillTemplate(gapTemplate, "6 unread messages", DAY_START + 14 * HOUR + 10 * MIN, nextId()));

  // 4) Six more events to reach exactly 500: Calendar at 18:30, 30s apart
  //    (one burst of 6 in Calendar#bot@18).
  const loneTemplate = TEMPLATES[4] as Template;
  const loneStart = DAY_START + 18 * HOUR + 30 * MIN;
  for (let i = 0; i < 6; i++) {
    events.push(
      fillTemplate(loneTemplate, `Meeting in ${15 + i} minutes`, loneStart + i * 30 * 1000, nextId()),
    );
  }

  expect(events).toHaveLength(500);
  return events;
}

const FIXTURE = buildFixture();

function findCluster(result: ClusterResult, app: string, sender: string, hour: number): Cluster {
  const matches = result.clusters.filter((c) => c.app === app && c.sender === sender && c.hourBucket === hour);
  expect(matches.length, `expected exactly one cluster for ${app}/${sender}@${hour}`).toBe(1);
  return matches[0] as Cluster;
}

describe("clusterEvents over a seeded 500-event fixture", () => {
  it("clusters all 500 events into the expected number of clusters", () => {
    const result = clusterEvents(FIXTURE);
    expect(result.totalEvents).toBe(500);

    // Expected cluster count:
    //   - 5 templates x 3 hours = 15 clusters (Slack#general, Slack#random,
    //     Mail#boss, Mail#news, Calendar#bot).
    //   - GitHub/ci-bot has 2 distinct fingerprints ("build passed" vs
    //     "build failed") x 3 hours = 6 clusters.
    //   - The burst storm lands in Slack#general@10 (a 16th cluster).
    //   - The gap pair lands in Mail#news@14 (a 17th cluster).
    //   - The lone Calendar group lands in Calendar#bot@18 (a 24th cluster).
    expect(result.clusters).toHaveLength(24);

    // Every event belongs to exactly one cluster.
    const allIds = result.clusters.flatMap((c) => c.eventIds);
    expect(allIds).toHaveLength(500);
    expect(new Set(allIds).size).toBe(500);
  });

  it("collapses counter variants into one cluster per (app, sender, hour)", () => {
    const result = clusterEvents(FIXTURE);
    // Slack #general at 9:00 mixes "3 new mentions" and "✅ 17 new mentions".
    const c = findCluster(result, "Slack", "#general", 9);
    expect(c.count).toBeGreaterThan(0);
    // The cluster fingerprint is the normalized fingerprint of the latest title.
    expect(c.fingerprint).toBe(fingerprint(c.latestTitle));
    // No cluster key contains raw counter text.
    for (const cluster of result.clusters) {
      expect(cluster.key).toContain(fingerprint(cluster.latestTitle));
    }
  });

  it("groups the 12-event storm into exactly one burst", () => {
    const result = clusterEvents(FIXTURE);
    const storm = findCluster(result, "Slack", "#general", 10);
    expect(storm.count).toBe(12);
    expect(storm.bursts).toHaveLength(1);
    const burst = storm.bursts[0]!;
    expect(burst.count).toBe(12);
    expect(burst.eventIds).toHaveLength(12);
    expect(burst.endTs - burst.startTs).toBe(11 * 30 * 1000);
  });

  it("splits events 10 minutes apart into separate bursts", () => {
    const result = clusterEvents(FIXTURE);
    const gap = findCluster(result, "Mail", "news@corp.example", 14);
    expect(gap.count).toBe(2);
    expect(gap.bursts).toHaveLength(2);
    expect(gap.bursts.map((b) => b.count)).toEqual([1, 1]);
  });

  it("respects a custom burst window", () => {
    // With a 1-second window, even the 30s-apart storm splits into 12 bursts.
    const result = clusterEvents(FIXTURE, { burstWindowMs: 1000 });
    const storm = findCluster(result, "Slack", "#general", 10);
    expect(storm.bursts).toHaveLength(12);

    // With a 1-hour window, the gap pair merges into one burst.
    const wide = clusterEvents(FIXTURE, { burstWindowMs: HOUR });
    const gap = findCluster(wide, "Mail", "news@corp.example", 14);
    expect(gap.bursts).toHaveLength(1);
    expect(gap.bursts[0]?.count).toBe(2);
  });

  it("supports hourBuckets: 'none' to merge across the day", () => {
    const result = clusterEvents(FIXTURE, { hourBuckets: "none" });
    const byHour = clusterEvents(FIXTURE);
    // Every cluster now has bucket 0; Slack#general merges its hour clusters
    // plus the storm into one.
    const slackGeneral = result.clusters.filter((c) => c.app === "Slack" && c.sender === "#general");
    expect(slackGeneral).toHaveLength(1);
    expect(slackGeneral[0]?.hourBucket).toBe(0);
    const expected = byHour.clusters
      .filter((c) => c.app === "Slack" && c.sender === "#general")
      .reduce((acc, c) => acc + c.count, 0);
    expect(slackGeneral[0]?.count).toBe(expected);
    // Merging can only reduce the cluster count.
    expect(result.clusters.length).toBeLessThanOrEqual(byHour.clusters.length);
  });

  it("sorts clusters by count descending and reports total bursts", () => {
    const result = clusterEvents(FIXTURE);
    for (let i = 1; i < result.clusters.length; i++) {
      const prev = result.clusters[i - 1] as Cluster;
      const cur = result.clusters[i] as Cluster;
      expect(prev.count).toBeGreaterThanOrEqual(cur.count);
    }
    // totalBursts equals the sum of bursts across clusters.
    const sum = result.clusters.reduce((acc, c) => acc + c.bursts.length, 0);
    expect(result.totalBursts).toBe(sum);
    expect(result.totalBursts).toBeGreaterThan(0);
  });

  it("handles an empty event list", () => {
    const result = clusterEvents([]);
    expect(result.clusters).toEqual([]);
    expect(result.totalEvents).toBe(0);
    expect(result.totalBursts).toBe(0);
  });

  it("hourOfDay returns the local hour of a timestamp", () => {
    expect(hourOfDay(new Date(2024, 2, 15, 9, 30).getTime())).toBe(9);
    expect(hourOfDay(new Date(2024, 2, 15, 0, 0).getTime())).toBe(0);
    expect(hourOfDay(new Date(2024, 2, 15, 23, 59).getTime())).toBe(23);
  });
});