/**
 * Clustering + burst detection.
 *
 * Turns a flat list of InterruptEvents into Cluster objects the UI can render
 * as cards ("Slack #general — 142 interrupts, mostly 9:00-11:00") and the rule
 * forge can offer one-click actions against.
 *
 * A cluster is keyed by (app, sender, fingerprint, hour-of-day bucket):
 *   - app + sender: who interrupts you
 *   - fingerprint: what the notification looks like after normalization
 *     (so "3 new mentions" and "17 new mentions" land in the same cluster)
 *   - hour bucket: when it happens (0 = all day, otherwise a local hour)
 *
 * Burst detection groups consecutive same-cluster events that arrive within
 * `burstWindowMs` of each other into a single Burst, so a 20-message storm is
 * one burst, not 20 events.
 *
 * Pure logic only — no node:*, no dom. All time math uses the event's own ts.
 */

import type { InterruptEvent } from "./schema.js";
import { fingerprint } from "./normalize.js";

/** Default: N events of the same cluster within M ms form one burst. */
export const DEFAULT_BURST_WINDOW_MS = 5 * 60 * 1000;

/** Options for the clusterer. */
export interface ClusterOptions {
  /**
   * How to bucket events by time of day.
   * - "hour": bucket by local hour of day (0-23).
   * - "none": every event shares bucket 0 (one cluster per app+sender+fingerprint).
   * Defaults to "hour".
   */
  hourBuckets?: "hour" | "none";
  /** Consecutive same-cluster events within this window form one burst. */
  burstWindowMs?: number;
}

/** A burst: consecutive same-cluster events close enough in time to be one storm. */
export interface Burst {
  /** Ids of the events in this burst, in log order. */
  eventIds: string[];
  /** Epoch ms of the first event in the burst. */
  startTs: number;
  /** Epoch ms of the last event in the burst. */
  endTs: number;
  /** Number of events in the burst. */
  count: number;
}

/** One cluster card: a group of similar interrupts from one sender at one time of day. */
export interface Cluster {
  /** Stable cluster key: app|sender|fingerprint|hourBucket. */
  key: string;
  app: string;
  sender: string;
  /** Normalization fingerprint of the most recent title in the cluster. */
  fingerprint: string;
  /** Local hour bucket (0-23), or 0 when hourBuckets is "none". */
  hourBucket: number;
  /** Number of events in the cluster. */
  count: number;
  /** Epoch ms of the first event. */
  firstTs: number;
  /** Epoch ms of the last event. */
  lastTs: number;
  /** The most recent raw title seen in this cluster. */
  latestTitle: string;
  /** The most recent task seen in this cluster (may be null). */
  latestTask: string | null;
  /** Bursts detected within this cluster, in time order. */
  bursts: Burst[];
  /** Ids of all events in the cluster, in log order. */
  eventIds: string[];
}

/** Result of clustering a whole event list. */
export interface ClusterResult {
  /** Clusters sorted by count descending, then by lastTs descending. */
  clusters: Cluster[];
  /** Total events that were clustered. */
  totalEvents: number;
  /** Total bursts detected across all clusters. */
  totalBursts: number;
}

/** Local hour (0-23) of an epoch-ms timestamp. */
export function hourOfDay(ts: number): number {
  return new Date(ts).getHours();
}

/**
 * Cluster a list of interrupt events.
 *
 * Events are grouped by (app, sender, fingerprint(title), hour bucket). Within
 * each cluster, consecutive events whose gap from the previous event is at most
 * `burstWindowMs` are merged into one burst.
 */
export function clusterEvents(
  events: readonly InterruptEvent[],
  options: ClusterOptions = {},
): ClusterResult {
  const hourBuckets = options.hourBuckets ?? "hour";
  const burstWindowMs = options.burstWindowMs ?? DEFAULT_BURST_WINDOW_MS;

  // Group events by cluster key, preserving log order within each group.
  const groups = new Map<string, InterruptEvent[]>();
  for (const ev of events) {
    const fp = fingerprint(ev.title);
    const bucket = hourBuckets === "hour" ? hourOfDay(ev.ts) : 0;
    const key = `${ev.app}|${ev.sender}|${fp}|${bucket}`;
    const list = groups.get(key);
    if (list) {
      list.push(ev);
    } else {
      groups.set(key, [ev]);
    }
  }

  const clusters: Cluster[] = [];
  let totalBursts = 0;

  for (const [key, group] of groups) {
    // Events within a group are already in log order (Map preserves insertion).
    const first = group[0] as InterruptEvent;
    const last = group[group.length - 1] as InterruptEvent;

    // Burst detection: walk the group, starting a new burst whenever the gap
    // from the previous event exceeds the window.
    const bursts: Burst[] = [];
    let current: Burst | null = null;
    let prevTs = 0;
    for (const ev of group) {
      if (current === null || ev.ts - prevTs > burstWindowMs) {
        current = { eventIds: [ev.id], startTs: ev.ts, endTs: ev.ts, count: 1 };
        bursts.push(current);
      } else {
        current.eventIds.push(ev.id);
        current.endTs = ev.ts;
        current.count += 1;
      }
      prevTs = ev.ts;
    }
    totalBursts += bursts.length;

    clusters.push({
      key,
      app: first.app,
      sender: first.sender,
      fingerprint: fingerprint(last.title),
      hourBucket: hourBuckets === "hour" ? hourOfDay(first.ts) : 0,
      count: group.length,
      firstTs: first.ts,
      lastTs: last.ts,
      latestTitle: last.title,
      latestTask: last.task,
      bursts,
      eventIds: group.map((e) => e.id),
    });
  }

  clusters.sort((a, b) => b.count - a.count || b.lastTs - a.lastTs);

  return { clusters, totalEvents: events.length, totalBursts };
}