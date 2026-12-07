/**
 * @pingledger/core — pure, DOM-free ESM core.
 *
 * Ports (injected by hosts): Store, Clock, CaptureAdapter, RuleHost.
 * This module must never import node:*, dom, or any UI library.
 */

/** A clock port: everything time-related goes through here. */
export interface Clock {
  now(): number;
}

/** A deterministic clock for tests and replays. */
export class FixedClock implements Clock {
  private t: number;
  constructor(t: number) {
    this.t = t;
  }
  now(): number {
    return this.t;
  }
  advance(ms: number): void {
    this.t += ms;
  }
}

export * from "./schema.js";
export * from "./jsonl.js";
export * from "./log.js";
export * from "./sqlite.js";
export * from "./capture.js";
export * from "./normalize.js";
export * from "./cluster.js";
export * from "./rules.js";
export * from "./backtest.js";
export * from "./decide.js";
export * from "./feedback.js";
export * from "./host.js";

export const CORE_NAME = "@pingledger/core";
export const CORE_VERSION = "0.1.0";

/** Smoke-level sanity check used by the workspace smoke test. */
export function coreInfo(): { name: string; version: string; ports: string[] } {
  return {
    name: CORE_NAME,
    version: CORE_VERSION,
    ports: ["Store", "Clock", "CaptureAdapter", "RuleHost"],
  };
}