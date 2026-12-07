/**
 * RuleHost tests — the port that enforces suppression.
 *
 * Covers:
 *   - RecordingRuleHost records apply/undo/digest calls.
 *   - buildEnforcementCommand produces the right OS command per platform
 *     (macOS shortcuts, Linux gdbus/KDE DND, Windows PowerShell registry).
 *   - OsRuleHost enforces through an injected CommandRunner: apply runs the
 *     command, undo re-enforces with "allow", digest delivers via the
 *     platform's notification command, and failures propagate.
 */
import { describe, it, expect } from "vitest";
import {
  RecordingRuleHost,
  OsRuleHost,
  buildEnforcementCommand,
  type CommandRunner,
  type DecisionDraft,
  type DigestItem,
  type InterruptEvent,
} from "../src/index.js";

const decision: DecisionDraft = {
  eventId: "e1",
  action: "mute",
  reason: 'rule "Mute Slack" (rule-0001) matched — mute',
  ruleId: "rule-0001",
};

function makeEvent(id: string): InterruptEvent {
  return {
    id,
    schema: 1,
    ts: 1700000000000,
    app: "Slack",
    sender: "#general",
    title: "3 new mentions",
    bodyHash: "e3b0c44298fc1c14",
    task: null,
    source: "cli",
  };
}

/** A CommandRunner fake that records commands and returns canned results. */
class FakeRunner implements CommandRunner {
  readonly ran: string[] = [];
  code = 0;
  output = "ok";
  run(command: string): { code: number; output: string } {
    this.ran.push(command);
    return { code: this.code, output: this.output };
  }
}

describe("RecordingRuleHost", () => {
  it("records apply calls with action and reason", () => {
    const host = new RecordingRuleHost();
    const res = host.apply(decision);
    expect(res.ok).toBe(true);
    expect(host.calls).toHaveLength(1);
    expect(host.calls[0]).toMatchObject({
      kind: "apply",
      target: "e1",
      action: "mute",
    });
    expect(host.calls[0]!.detail).toContain("rule-0001");
  });

  it("records undo calls", () => {
    const host = new RecordingRuleHost();
    host.undo("d1");
    expect(host.calls[0]).toMatchObject({ kind: "undo", target: "d1" });
  });

  it("records digest calls with item count", () => {
    const host = new RecordingRuleHost();
    const items: DigestItem[] = [
      { event: makeEvent("e1"), digestAt: [9, 13, 17] },
      { event: makeEvent("e2"), digestAt: [9] },
    ];
    const res = host.digest(items);
    expect(res.ok).toBe(true);
    expect(host.calls[0]).toMatchObject({ kind: "digest", itemCount: 2 });
  });
});

describe("buildEnforcementCommand", () => {
  it("macOS: runs the Shortcuts action with the decision payload", () => {
    const cmds = buildEnforcementCommand("darwin", decision);
    expect(cmds).toHaveLength(1);
    expect(cmds[0]!.command).toContain("shortcuts run");
    expect(cmds[0]!.command).toContain("PingLedger Mute");
    expect(cmds[0]!.command).toContain("e1");
    expect(cmds[0]!.command).toContain("mute");
  });

  it("macOS: honors a custom shortcut name", () => {
    const cmds = buildEnforcementCommand("darwin", decision, {
      shortcutName: "My Focus Toggle",
    });
    expect(cmds[0]!.command).toContain("My Focus Toggle");
  });

  it("linux: toggles KDE DND on for mute/defer, off for allow/batch", () => {
    const mute = buildEnforcementCommand("linux", decision);
    expect(mute[0]!.command).toContain("gdbus call");
    expect(mute[0]!.command).toContain("org.kde.KWin");
    expect(mute[0]!.command).toContain("true");

    const defer = buildEnforcementCommand("linux", { ...decision, action: "defer" });
    expect(defer[0]!.command).toContain("true");

    const allow = buildEnforcementCommand("linux", { ...decision, action: "allow" });
    expect(allow[0]!.command).toContain("false");

    const batch = buildEnforcementCommand("linux", { ...decision, action: "batch" });
    expect(batch[0]!.command).toContain("false");
  });

  it("win32: writes a reversible registry suppression flag", () => {
    const cmds = buildEnforcementCommand("win32", decision);
    expect(cmds).toHaveLength(1);
    expect(cmds[0]!.command).toContain("powershell");
    expect(cmds[0]!.command).toContain("PushNotifications");
    expect(cmds[0]!.command).toContain("mute");
    expect(cmds[0]!.command).toContain("1");
  });

  it("shell-quotes single quotes in the payload safely", () => {
    const tricky: DecisionDraft = { ...decision, reason: "it's a trap" };
    const cmds = buildEnforcementCommand("darwin", tricky);
    // The payload contains a single quote; it must be escaped, not injected.
    expect(cmds[0]!.command).not.toContain("it's");
    expect(cmds[0]!.command).toContain("trap");
  });
});

describe("OsRuleHost", () => {
  const clock = { now: () => 1700000000000 };

  it("apply runs the platform command and tracks enforcement", () => {
    const runner = new FakeRunner();
    const host = new OsRuleHost({ platform: "linux", runner, clock });
    const res = host.apply(decision);
    expect(res.ok).toBe(true);
    expect(runner.ran).toHaveLength(1);
    expect(runner.ran[0]).toContain("gdbus");
    expect(host.enforcedIds()).toEqual(["e1"]);
  });

  it("apply failure propagates and is not tracked", () => {
    const runner = new FakeRunner();
    runner.code = 1;
    runner.output = "dbus: did not emit a reply";
    const host = new OsRuleHost({ platform: "linux", runner, clock });
    const res = host.apply(decision);
    expect(res.ok).toBe(false);
    expect(res.detail).toContain("command failed");
    expect(host.enforcedIds()).toEqual([]);
  });

  it("undo re-enforces with allow and clears enforcement", () => {
    const runner = new FakeRunner();
    const host = new OsRuleHost({ platform: "linux", runner, clock });
    host.apply(decision);
    const res = host.undo("e1");
    expect(res.ok).toBe(true);
    expect(runner.ran).toHaveLength(2);
    expect(runner.ran[1]).toContain("false"); // DND off
    expect(host.enforcedIds()).toEqual([]);
  });

  it("undo of an unknown decision fails cleanly", () => {
    const runner = new FakeRunner();
    const host = new OsRuleHost({ platform: "linux", runner, clock });
    const res = host.undo("nope");
    expect(res.ok).toBe(false);
    expect(runner.ran).toHaveLength(0);
  });

  it("digest delivers via notify-send on linux", () => {
    const runner = new FakeRunner();
    const host = new OsRuleHost({ platform: "linux", runner, clock });
    const res = host.digest([{ event: makeEvent("e1"), digestAt: [9, 13, 17] }]);
    expect(res.ok).toBe(true);
    expect(runner.ran[0]).toContain("notify-send");
    expect(runner.ran[0]).toContain("PingLedger digest");
    expect(res.detail).toContain("1 item(s)");
  });

  it("digest of an empty list is a no-op", () => {
    const runner = new FakeRunner();
    const host = new OsRuleHost({ platform: "linux", runner, clock });
    const res = host.digest([]);
    expect(res.ok).toBe(true);
    expect(runner.ran).toHaveLength(0);
  });

  it("macOS digest uses osascript", () => {
    const runner = new FakeRunner();
    const host = new OsRuleHost({ platform: "darwin", runner, clock });
    host.digest([{ event: makeEvent("e1"), digestAt: [9] }]);
    expect(runner.ran[0]).toContain("osascript");
  });

  it("windows digest uses a PowerShell balloon tip", () => {
    const runner = new FakeRunner();
    const host = new OsRuleHost({ platform: "win32", runner, clock });
    host.digest([{ event: makeEvent("e1"), digestAt: [9] }]);
    expect(runner.ran[0]).toContain("powershell");
    expect(runner.ran[0]).toContain("NotifyIcon");
  });
});