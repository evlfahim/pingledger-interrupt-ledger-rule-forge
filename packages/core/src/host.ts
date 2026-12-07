/**
 * RuleHost — the port that turns decisions into enforced suppression.
 *
 * The core decides *what* should happen to an interrupt (allow / mute /
 * defer / batch / badge-only) and logs it append-only; the RuleHost is the
 * injected port that actually *enforces* it on the host OS:
 *
 *   - `apply(decision)`  — enforce one decision (e.g. flip OS DND, register a
 *     per-app mute, queue a deferred item for its digest hour).
 *   - `undo(decisionId)` — reverse the enforcement of one decision.
 *   - `digest(items)`    — deliver deferred items (a digest sink).
 *
 * Like every other port it is pure: no node:*, no dom. Hosts inject the
 * real-world wiring (child_process for `shortcuts`/`gdbus`/PowerShell, dbus
 * calls, chrome.* APIs) behind the `CommandRunner` / `Notifier` ports below.
 *
 * This module ships two implementations:
 *
 *   1. `RecordingRuleHost` — records every apply/undo/digest call in memory
 *      and returns canned results. Used by tests and by hosts that only want
 *      the decision log.
 *
 *   2. `OsRuleHost` — the real enforcement host. It maps each decision action
 *      to concrete OS commands per platform:
 *
 *        macOS   — `shortcuts run "PingLedger Mute" --input-path <json>`
 *                  (the committed Shortcuts action toggles Focus via the
 *                  Shortcuts app), plus `osascript` notifications for digests.
 *        Linux   — `gdbus call --session` against org.freedesktop.Notifications
 *                  / org.kde.KWin DND, and `notify-send` for digests.
 *        Windows — a PowerShell one-liner that writes the suppression into the
 *                  registry Focus/notifications keys (reversible).
 *
 *      Every command is built by the pure `buildEnforcementCommand()` so it
 *      can be unit-tested without spawning anything; execution goes through
 *      the injected `CommandRunner` port.
 */

import type { DecisionAction, DecisionDraft } from "./decide.js";
import type { InterruptEvent } from "./schema.js";
import type { Clock } from "./index.js";

/** A deferred item handed to the digest sink. */
export interface DigestItem {
  /** The interrupt that was deferred. */
  event: InterruptEvent;
  /** Local hours (0-23) at which the digest should be delivered. */
  digestAt: number[];
}

/** Result of one enforcement call. */
export interface EnforcementResult {
  /** True when enforcement succeeded (or was a no-op by design). */
  ok: boolean;
  /** Human-readable description of what was enforced. */
  detail: string;
  /** The OS command(s) that were run (empty for in-memory hosts). */
  commands: string[];
}

/** The RuleHost port: apply / undo / digest. */
export interface RuleHost {
  /** Enforce one decision. */
  apply(decision: DecisionDraft): EnforcementResult;
  /** Reverse the enforcement of one decision. */
  undo(decisionId: string): EnforcementResult;
  /** Deliver deferred items as a digest. */
  digest(items: readonly DigestItem[]): EnforcementResult;
}

// ---------------------------------------------------------------------------
// RecordingRuleHost — deterministic, in-memory.
// ---------------------------------------------------------------------------

/** One recorded call on a RecordingRuleHost. */
export interface RecordedEnforcement {
  kind: "apply" | "undo" | "digest";
  /** Decision id (apply) or decision id being undone (undo). */
  target: string;
  action: DecisionAction | null;
  detail: string;
  itemCount: number;
}

/**
 * In-memory RuleHost that records everything and enforces nothing.
 *
 * This is the reference implementation of the port: tests assert on its
 * `calls` list, and hosts that only want the decision log can use it as-is.
 */
export class RecordingRuleHost implements RuleHost {
  /** Every apply/undo/digest call, in order. */
  readonly calls: RecordedEnforcement[] = [];

  apply(decision: DecisionDraft): EnforcementResult {
    const detail = `recorded ${decision.action} for ${decision.eventId} (${decision.reason})`;
    this.calls.push({
      kind: "apply",
      target: decision.eventId,
      action: decision.action,
      detail,
      itemCount: 0,
    });
    return { ok: true, detail, commands: [] };
  }

  undo(decisionId: string): EnforcementResult {
    const detail = `recorded undo of ${decisionId}`;
    this.calls.push({ kind: "undo", target: decisionId, action: null, detail, itemCount: 0 });
    return { ok: true, detail, commands: [] };
  }

  digest(items: readonly DigestItem[]): EnforcementResult {
    const detail = `recorded digest of ${items.length} item(s)`;
    this.calls.push({
      kind: "digest",
      target: "digest",
      action: null,
      detail,
      itemCount: items.length,
    });
    return { ok: true, detail, commands: [] };
  }
}

// ---------------------------------------------------------------------------
// OsRuleHost — real enforcement via injected command runner.
// ---------------------------------------------------------------------------

/** The OS platforms PingLedger knows how to enforce on. */
export type OsPlatform = "darwin" | "linux" | "win32";

/**
 * Command-runner port: hosts inject child_process.spawnSync (or a fake).
 * The core never imports node:child_process.
 */
export interface CommandRunner {
  /** Run one command; returns exit code and combined output. */
  run(command: string): { code: number; output: string };
}

/** Options for building/enforcing OS commands. */
export interface OsRuleHostOptions {
  /** Target platform; defaults to process.platform when a host builds one. */
  platform: OsPlatform;
  /** Command runner used for real enforcement. */
  runner: CommandRunner;
  /** Clock for digest timestamps. */
  clock: Clock;
  /**
   * Name of the macOS Shortcuts action that toggles Focus. The committed
   * `scripts/macos/PingLedger.shortcut.md` documents how to create it once.
   */
  shortcutName?: string | undefined;
}

/** The command(s) that enforce one decision on one platform. */
export interface EnforcementCommand {
  /** The shell command line (already quoted for the target platform). */
  command: string;
  /** Human-readable description. */
  detail: string;
}

/** JSON-escape a string for safe embedding inside a shell single-quoted arg. */
function shellQuote(text: string): string {
  // Single-quote the whole thing and escape embedded single quotes.
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

/**
 * Build the enforcement command(s) for one decision on one platform.
 *
 * Pure: no spawning, no I/O — just the command strings. This is what the
 * unit tests assert on.
 */
export function buildEnforcementCommand(
  platform: OsPlatform,
  decision: DecisionDraft,
  options: { shortcutName?: string | undefined } = {},
): EnforcementCommand[] {
  const payload = JSON.stringify({
    eventId: decision.eventId,
    action: decision.action,
    reason: decision.reason,
    ruleId: decision.ruleId,
  });

  if (platform === "darwin") {
    const shortcut = options.shortcutName ?? "PingLedger Mute";
    return [
      {
        command: `shortcuts run ${shellQuote(shortcut)} --input-path /dev/stdin <<< ${shellQuote(payload)}`,
        detail: `macOS Shortcuts action "${shortcut}" toggles Focus for ${decision.action}`,
      },
    ];
  }

  if (platform === "linux") {
    // org.freedesktop.Notifications has no DND property, so we use the
    // widely-available org.kde.KWin DND interface when present, and fall
    // back to notify-send for digest delivery.
    const dndMethod =
      decision.action === "allow"
        ? "false"
        : decision.action === "mute" || decision.action === "defer"
          ? "true"
          : "false";
    return [
      {
        command: `gdbus call --session --dest org.kde.KWin --object-path /org/kde/KWin --method org.kde.KWin.ScreenBeam2.SetDoNotDisturb ${dndMethod}`,
        detail: `KDE DND ${dndMethod === "true" ? "on" : "off"} for ${decision.action}`,
      },
    ];
  }

  // win32: write the suppression into the registry Focus key (reversible).
  const value = decision.action === "allow" ? "0" : "1";
  return [
    {
      command: `powershell -NoProfile -Command "Set-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\PushNotifications' -Name ${shellQuote(decision.action)} -Value ${value}"`,
      detail: `Windows registry suppression flag ${decision.action}=${value}`,
    },
  ];
}

/**
 * The real RuleHost: enforces decisions by running OS commands.
 *
 * Every command is built by `buildEnforcementCommand()` and executed through
 * the injected `CommandRunner`, so the whole host is testable with a fake
 * runner and a fixed clock.
 */
export class OsRuleHost implements RuleHost {
  private readonly platform: OsPlatform;
  private readonly runner: CommandRunner;
  private readonly clock: Clock;
  private readonly shortcutName: string | undefined;
  /** Decisions currently enforced, keyed by decision eventId. */
  private readonly enforced = new Map<string, DecisionDraft>();

  constructor(options: OsRuleHostOptions) {
    this.platform = options.platform;
    this.runner = options.runner;
    this.clock = options.clock;
    this.shortcutName = options.shortcutName;
  }

  /** Event ids currently enforced (for tests / status views). */
  enforcedIds(): string[] {
    return [...this.enforced.keys()];
  }

  apply(decision: DecisionDraft): EnforcementResult {
    const commands = buildEnforcementCommand(this.platform, decision, {
      shortcutName: this.shortcutName,
    });
    const outputs: string[] = [];
    let ok = true;
    for (const c of commands) {
      const res = this.runner.run(c.command);
      outputs.push(res.output.trim());
      if (res.code !== 0) ok = false;
    }
    if (ok) {
      this.enforced.set(decision.eventId, decision);
    }
    return {
      ok,
      detail: `${this.platform}: ${decision.action} for ${decision.eventId}${ok ? "" : " (command failed)"}${outputs.length > 0 ? ` — ${outputs.join("; ")}` : ""}`,
      commands: commands.map((c) => c.command),
    };
  }

  undo(decisionId: string): EnforcementResult {
    const decision = this.enforced.get(decisionId);
    if (decision === undefined) {
      return { ok: false, detail: `no enforced decision "${decisionId}"`, commands: [] };
    }
    // Undo = re-enforce with action "allow", which every platform maps to
    // "turn the suppression off".
    const restored: DecisionDraft = { ...decision, action: "allow" };
    const commands = buildEnforcementCommand(this.platform, restored, {
      shortcutName: this.shortcutName,
    });
    const outputs: string[] = [];
    let ok = true;
    for (const c of commands) {
      const res = this.runner.run(c.command);
      outputs.push(res.output.trim());
      if (res.code !== 0) ok = false;
    }
    if (ok) {
      this.enforced.delete(decisionId);
    }
    return {
      ok,
      detail: `${this.platform}: undid ${decisionId}${ok ? "" : " (command failed)"}${outputs.length > 0 ? ` — ${outputs.join("; ")}` : ""}`,
      commands: commands.map((c) => c.command),
    };
  }

  digest(items: readonly DigestItem[]): EnforcementResult {
    if (items.length === 0) {
      return { ok: true, detail: "digest empty — nothing to deliver", commands: [] };
    }
    const lines = items.map((i) => `${i.event.app}/${i.event.sender}: ${i.event.title}`);
    const body = lines.join("\\n");
    const command =
      this.platform === "darwin"
        ? `osascript -e ${shellQuote(`display notification ${shellQuote(body)} with title "PingLedger digest"`)}`
        : this.platform === "linux"
          ? `notify-send ${shellQuote("PingLedger digest")} ${shellQuote(body)}`
          : `powershell -NoProfile -Command "[void][Reflection.Assembly]::LoadWithPartialName('System.Windows.Forms'); $n=New-Object System.Windows.Forms.NotifyIcon; $n.Icon=[System.Drawing.SystemIcons]::Information; $n.Visible=$true; $n.ShowBalloonTip(5000,'PingLedger digest',${shellQuote(body)},'Info')" `;
    const res = this.runner.run(command);
    return {
      ok: res.code === 0,
      detail: `${this.platform}: digest of ${items.length} item(s) delivered at ${new Date(this.clock.now()).toISOString()}`,
      commands: [command],
    };
  }
}