import { describe, expect, it } from "vitest";
import { coreInfo, FixedClock, CORE_NAME, CORE_VERSION } from "@pingledger/core";

describe("core smoke test", () => {
  it("imports the core package and exposes its identity", () => {
    const info = coreInfo();
    expect(info.name).toBe(CORE_NAME);
    expect(info.version).toBe(CORE_VERSION);
    expect(info.ports).toEqual(["Store", "Clock", "CaptureAdapter", "RuleHost"]);
  });

  it("provides a deterministic FixedClock port", () => {
    const clock = new FixedClock(1000);
    expect(clock.now()).toBe(1000);
    clock.advance(250);
    expect(clock.now()).toBe(1250);
  });
});