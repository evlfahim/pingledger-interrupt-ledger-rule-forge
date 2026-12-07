/**
 * PingLedger CLI — thin consumer of @pingledger/core.
 *
 * Everything is written to a single portable `./data` folder next to the
 * working directory:
 *
 *   data/events.jsonl   append-only interrupt log (source of truth)
 *   data/decisions.jsonl append-only decision log (undoable)
 *   data/rules.json     the rule file (proposed/applied rules)
 *   data/task.json      the currently active task (stamped onto new events)
 *   data/digest-*.md    exported digests
 *   data/export.json    full export (events + decisions + rules)
 *
 * Commands:
 *   ledger record --app A --sender S --title T [--body B] [--task X]
 *   ledger record-stdin            # read JSONL events from stdin until EOF
 *   ledger task start "write Q3 report" | task stop | task show
 *   ledger clusters [--limit N]
 *   ledger propose --cluster <key> --action mute|defer|batch|badge-only|allow [--name N]
 *   ledger apply [--force] [--enforce]
 *   ledger digest [--format md|csv]
 *   ledger missed --event <id>
 *   ledger undo <decisionId>
 *   ledger export
 */
import { mkdirSync, readFileSync, writeFileSync, appendFileSync, existsSync, readSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  JsonlLogStore,
  DecisionLogStore,
  FeedbackLogStore,
  OsRuleHost,
  StdinJsonlAdapter,
  pipeAdapterToStore,
  clusterEvents,
  decideInterrupt,
  backtestRule,
  markMissed,
  parseRuleFile,
  serializeRuleFile,
  makeRule,
  fingerprint,
  RULE_SCHEMA_VERSION,
  type Clock,
  type LogStorage,
  type Rule,
  type RuleFile,
  type RuleActionType,
  type InterruptEvent,
  type Cluster,
  type CommandRunner,
  type OsPlatform,
} from "@pingledger/core";

// ---------------------------------------------------------------------------
// Host wiring: ./data folder, real clock, fs-backed LogStorage ports.
// ---------------------------------------------------------------------------

const DATA_DIR = join(process.cwd(), "data");

function ensureDataDir(): void {
  mkdirSync(DATA_DIR, { recursive: true });
}

const EVENTS_PATH = join(DATA_DIR, "events.jsonl");
const DECISIONS_PATH = join(DATA_DIR, "decisions.jsonl");
const RULES_PATH = join(DATA_DIR, "rules.json");
const TASK_PATH = join(DATA_DIR, "task.json");

/** Real wall clock. */
const clock: Clock = { now: () => Date.now() };

/** fs-backed LogStorage port for the interrupt log. */
const eventStorage: LogStorage = {
  read(): string {
    return existsSync(EVENTS_PATH) ? readFileSync(EVENTS_PATH, "utf8") : "";
  },
  append(text: string): void {
    ensureDataDir();
    appendFileSync(EVENTS_PATH, text);
  },
};

/** fs-backed LogStorage port for the decision log. */
const decisionStorage: LogStorage = {
  read(): string {
    return existsSync(DECISIONS_PATH) ? readFileSync(DECISIONS_PATH, "utf8") : "";
  },
  append(text: string): void {
    ensureDataDir();
    appendFileSync(DECISIONS_PATH, text);
  },
};

const logStore = new JsonlLogStore(eventStorage, clock);
const decisionStore = new DecisionLogStore(decisionStorage, clock);

/** fs-backed LogStorage port for the append-only "missed it" feedback log. */
const FEEDBACK_PATH = join(DATA_DIR, "feedback.jsonl");
const feedbackStorage: LogStorage = {
  read(): string {
    return existsSync(FEEDBACK_PATH) ? readFileSync(FEEDBACK_PATH, "utf8") : "";
  },
  append(text: string): void {
    ensureDataDir();
    appendFileSync(FEEDBACK_PATH, text);
  },
};
const feedbackStore = new FeedbackLogStore(feedbackStorage, clock);

// ---------------------------------------------------------------------------
// RuleHost wiring: real OS enforcement via child_process.
// ---------------------------------------------------------------------------

/** Map node's process.platform onto PingLedger's OsPlatform. */
function currentPlatform(): OsPlatform {
  switch (process.platform) {
    case "darwin":
      return "darwin";
    case "win32":
      return "win32";
    default:
      return "linux";
  }
}

/** Real CommandRunner: spawn the command through the platform shell. */
const commandRunner: CommandRunner = {
  run(command: string): { code: number; output: string } {
    const res = spawnSync(command, { shell: true, encoding: "utf8", timeout: 10_000 });
    return {
      code: res.status ?? 1,
      output: `${res.stdout ?? ""}${res.stderr ?? ""}`,
    };
  },
};

/** Build the real OsRuleHost for this machine. */
function buildOsRuleHost(): OsRuleHost {
  return new OsRuleHost({
    platform: currentPlatform(),
    runner: commandRunner,
    clock,
  });
}

// ---------------------------------------------------------------------------
// Task context
// ---------------------------------------------------------------------------

function getActiveTask(): string | null {
  if (!existsSync(TASK_PATH)) return null;
  try {
    const v = JSON.parse(readFileSync(TASK_PATH, "utf8")) as { task?: unknown };
    return typeof v.task === "string" && v.task !== "" ? v.task : null;
  } catch {
    return null;
  }
}

function setActiveTask(task: string | null): void {
  ensureDataDir();
  writeFileSync(TASK_PATH, JSON.stringify({ task }, null, 2) + "\n");
}

// ---------------------------------------------------------------------------
// Rules file helpers
// ---------------------------------------------------------------------------

function emptyRuleFile(): RuleFile {
  return { schema: RULE_SCHEMA_VERSION, rules: [] };
}

function loadRuleFile(): RuleFile {
  if (!existsSync(RULES_PATH)) return emptyRuleFile();
  return parseRuleFile(readFileSync(RULES_PATH, "utf8"));
}

function saveRuleFile(file: RuleFile): void {
  ensureDataDir();
  writeFileSync(RULES_PATH, serializeRuleFile(file) + "\n");
}

function nextRuleId(rules: readonly Rule[]): string {
  let max = 0;
  for (const r of rules) {
    const m = /^rule-(\d+)$/.exec(r.id);
    if (m && m[1] !== undefined) {
      max = Math.max(max, Number(m[1]));
    }
  }
  return `rule-${String(max + 1).padStart(4, "0")}`;
}

// ---------------------------------------------------------------------------
// Arg parsing
// ---------------------------------------------------------------------------

interface Args {
  flags: Map<string, string>;
  positional: string[];
}

function parseArgs(argv: readonly string[]): Args {
  const flags = new Map<string, string>();
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags.set(key, next);
        i += 1;
      } else {
        flags.set(key, "true");
      }
    } else {
      positional.push(a);
    }
  }
  return { flags, positional };
}

function fail(msg: string): never {
  console.error(`error: ${msg}`);
  process.exit(1);
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function fmtTs(ts: number): string {
  return new Date(ts).toISOString();
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

function cmdRecord(args: Args): void {
  const app = args.flags.get("app");
  const sender = args.flags.get("sender");
  const title = args.flags.get("title");
  if (app === undefined || sender === undefined || title === undefined) {
    fail("record requires --app, --sender and --title");
  }
  const body = args.flags.get("body") ?? "";
  const task = args.flags.get("task") ?? getActiveTask();
  // The schema requires a non-empty bodyHash; when there is no body we hash
  // the empty string so the field stays a stable SHA256 hex digest.
  const bodyHash = sha256(body);
  const event = logStore.append({
    app,
    sender,
    title,
    bodyHash,
    task,
    source: "cli",
  });
  console.log(`recorded ${event.id} — ${event.app} / ${event.sender}: "${event.title}"`);
}

/**
 * `record-stdin` — the stdin JSONL pipe adapter.
 *
 * Reads one JSON event per line from stdin until EOF (e.g.
 * `tail -f ~/pingledger-inbox/*.jsonl | ledger record-stdin`), appends every
 * valid line to the ledger, and reports bad lines without aborting the pipe.
 */
function cmdRecordStdin(): void {
  const chunks: string[] = [];
  // Synchronously drain stdin until EOF; pipes from scripts close on exit.
  const fd = process.stdin.fd;
  const buf = Buffer.alloc(64 * 1024);
  for (;;) {
    let bytes: number;
    try {
      bytes = readSync(fd, buf, 0, buf.length, null);
    } catch (err) {
      // EAGAIN on a non-blocking pipe means "no data right now"; treat as EOF.
      if ((err as NodeJS.ErrnoException).code === "EAGAIN") break;
      throw err;
    }
    if (bytes === 0) break;
    chunks.push(buf.subarray(0, bytes).toString("utf8"));
  }
  const text = chunks.join("");

  let cursor = 0;
  const source = {
    readLine(): string | null {
      if (cursor >= text.length) return null;
      const nl = text.indexOf("\n", cursor);
      const end = nl === -1 ? text.length : nl;
      const line = text.slice(cursor, end);
      cursor = end + 1;
      return line;
    },
  };

  const adapter = new StdinJsonlAdapter(source, "stdin");
  let recorded = 0;
  pipeAdapterToStore(adapter, {
    append(input) {
      logStore.append(input);
      recorded += 1;
    },
  });
  adapter.poll();

  for (const err of adapter.lastErrors) {
    console.error(`skipped bad line (${err.reason}): ${err.raw.slice(0, 120)}`);
  }
  console.log(`recorded ${recorded} event(s) from stdin`);
}

function cmdTask(args: Args): void {
  const [sub, ...rest] = args.positional;
  if (sub === "start") {
    const task = rest.join(" ");
    if (task === "") fail('task start requires a task description');
    setActiveTask(task);
    console.log(`task started: ${task}`);
  } else if (sub === "stop") {
    setActiveTask(null);
    console.log("task stopped");
  } else if (sub === "show") {
    const task = getActiveTask();
    console.log(task === null ? "no active task" : `active task: ${task}`);
  } else {
    fail("usage: ledger task start <desc> | task stop | task show");
  }
}

function loadClusters(): { clusters: Cluster[]; totalEvents: number; totalBursts: number } {
  ensureDataDir();
  const { events, corrupt } = logStore.replay();
  if (corrupt.length > 0) {
    console.error(`warning: ${corrupt.length} corrupt line(s) in ${EVENTS_PATH} (recovered)`);
  }
  return clusterEvents(events);
}

function cmdClusters(args: Args): void {
  const limitFlag = args.flags.get("limit");
  const limit = limitFlag === undefined ? 10 : Number(limitFlag);
  const { clusters, totalEvents, totalBursts } = loadClusters();
  if (clusters.length === 0) {
    console.log("no interrupts recorded yet");
    return;
  }
  console.log(`${totalEvents} events → ${clusters.length} clusters, ${totalBursts} bursts`);
  const shown = Number.isFinite(limit) && limit > 0 ? clusters.slice(0, limit) : clusters;
  for (const c of shown) {
    const hours =
      c.hourBucket === 0 ? "all-day" : `${String(c.hourBucket).padStart(2, "0")}:00`;
    console.log(
      `  [${c.key}] ${c.app} / ${c.sender} — ${c.count} events, ${c.bursts.length} bursts, ${hours}, latest: "${c.latestTitle}"`,
    );
  }
}

function cmdPropose(args: Args): void {
  const clusterKey = args.flags.get("cluster");
  const action = args.flags.get("action");
  if (clusterKey === undefined || action === undefined) {
    fail("propose requires --cluster <key> and --action <mute|defer|batch|badge-only|allow>");
  }
  if (!["mute", "defer", "batch", "badge-only", "allow"].includes(action)) {
    fail(`--action must be one of mute, defer, batch, badge-only, allow (got "${action}")`);
  }
  const { clusters } = loadClusters();
  const cluster = clusters.find((c) => c.key === clusterKey);
  if (cluster === undefined) {
    fail(`no cluster with key "${clusterKey}" — run \`ledger clusters\` to list keys`);
  }

  const file = loadRuleFile();
  const name = args.flags.get("name") ?? `Mute ${cluster.app} / ${cluster.sender}`;
  const rule = makeRule({
    id: nextRuleId(file.rules),
    name,
    match: {
      app: cluster.app,
      sender: cluster.sender,
      fingerprint: cluster.fingerprint,
    },
    action: { type: action as RuleActionType },
    priority: 10,
    createdAt: clock.now(),
  });

  // Backtest the candidate against history before it can be applied.
  const { events } = logStore.replay();
  const report = backtestRule(rule, events, { now: clock.now() });

  file.rules.push(rule);
  saveRuleFile(file);

  console.log(`proposed ${rule.id}: ${rule.name} → ${action}`);
  console.log(
    `  backtest: ${report.matchedCount} matched, ${report.suppressedCount} suppressed, ` +
      `${report.distinctSenders} distinct sender(s), risk ${report.riskScore.toFixed(2)} ` +
      `(threshold ${report.reviewThreshold.toFixed(2)})`,
  );
  if (report.needsReview) {
    console.log("  ⚠ needs review: risk score is above the review threshold.");
    console.log("  apply with `ledger apply --force` to override, or edit data/rules.json.");
  } else {
    console.log("  apply with `ledger apply`");
  }
}

function cmdApply(args: Args): void {
  const file = loadRuleFile();
  if (file.rules.length === 0) {
    fail("no rules to apply — run `ledger propose` first");
  }
  const { events } = logStore.replay();
  const now = clock.now();

  // Derive burst sizes exactly like the backtester so decisions match.
  const burstSizes = new Map<string, number>();
  for (const cluster of clusterEvents(events).clusters) {
    for (const burst of cluster.bursts) {
      for (const id of burst.eventIds) {
        burstSizes.set(id, burst.count);
      }
    }
  }

  const force = args.flags.has("force");
  let blocked = 0;
  for (const rule of file.rules) {
    const report = backtestRule(rule, events, { now });
    if (report.needsReview && !force) {
      blocked += 1;
      console.error(
        `blocked ${rule.id} "${rule.name}": risk ${report.riskScore.toFixed(2)} ≥ threshold ` +
          `${report.reviewThreshold.toFixed(2)} — re-run with --force to apply anyway`,
      );
    }
  }
  if (blocked > 0 && !force) {
    fail(`${blocked} rule(s) need review; use \`ledger apply --force\` to override`);
  }

  // Record decisions for every event under the (now-applied) rule set.
  let recorded = 0;
  for (const ev of events) {
    const draft = decideInterrupt(ev, file.rules, {
      now,
      burstSize: burstSizes.get(ev.id) ?? 1,
    });
    if (draft.action !== "allow") {
      decisionStore.record(draft);
      recorded += 1;
    }
  }
  console.log(`applied ${file.rules.length} rule(s); recorded ${recorded} suppression decision(s)`);

  // --enforce: hand every recorded decision to the real RuleHost so the OS
  // actually suppresses (macOS Focus via Shortcuts, Linux KDE DND via gdbus,
  // Windows registry flag). Failures are reported but never silent.
  if (args.flags.has("enforce")) {
    const host = buildOsRuleHost();
    const current = decisionStore.replay().current;
    let enforced = 0;
    let failed = 0;
    for (const decision of current.values()) {
      const res = host.apply(decision);
      if (res.ok) {
        enforced += 1;
      } else {
        failed += 1;
        console.error(`  enforcement failed for ${decision.id}: ${res.detail}`);
      }
    }
    console.log(
      `enforced ${enforced} decision(s) on ${currentPlatform()}` +
        (failed > 0 ? ` (${failed} failed — see above)` : ""),
    );
  }
}

function collectDigestItems(): { event: InterruptEvent; decisionAction: string }[] {
  const { events } = logStore.replay();
  const current = decisionStore.replay().current;
  const items: { event: InterruptEvent; decisionAction: string }[] = [];
  for (const ev of events) {
    const decision = current.get(ev.id);
    if (decision !== undefined && decision.action === "defer") {
      items.push({ event: ev, decisionAction: decision.action });
    }
  }
  return items;
}

function cmdDigest(args: Args): void {
  const format = args.flags.get("format") ?? "md";
  const items = collectDigestItems();
  ensureDataDir();

  if (format === "csv") {
    const lines = ["ts,id,app,sender,title,task"];
    for (const { event } of items) {
      const esc = (s: string): string => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
      lines.push(
        [
          fmtTs(event.ts),
          event.id,
          esc(event.app),
          esc(event.sender),
          esc(event.title),
          esc(event.task ?? ""),
        ].join(","),
      );
    }
    const out = join(DATA_DIR, `digest-${Date.now()}.csv`);
    writeFileSync(out, lines.join("\n") + "\n");
    console.log(`wrote ${out} (${items.length} deferred item(s))`);
    return;
  }

  if (format !== "md") {
    fail(`--format must be md or csv (got "${format}")`);
  }

  // Markdown: group deferred items by cluster.
  const { clusters } = clusterEvents(items.map((i) => i.event));
  const lines: string[] = ["# PingLedger digest", "", `Generated ${fmtTs(clock.now())}`, ""];
  if (clusters.length === 0) {
    lines.push("_Nothing was deferred — the digest is empty._");
  }
  for (const c of clusters) {
    lines.push(`## ${c.app} / ${c.sender} — ${c.count} deferred`);
    lines.push("");
    for (const id of c.eventIds) {
      const ev = items.find((i) => i.event.id === id)?.event;
      if (ev !== undefined) {
        lines.push(`- ${fmtTs(ev.ts)} — "${ev.title}"${ev.task === null ? "" : ` (task: ${ev.task})`}`);
      }
    }
    lines.push("");
  }
  const out = join(DATA_DIR, `digest-${Date.now()}.md`);
  writeFileSync(out, lines.join("\n") + "\n");
  console.log(`wrote ${out} (${items.length} deferred item(s) in ${clusters.length} cluster(s))`);
}

function cmdMissed(args: Args): void {
  const eventId = args.flags.get("event");
  if (eventId === undefined) {
    fail("missed requires --event <eventId>");
  }
  const { events } = logStore.replay();
  const decision = decisionStore.replay().current.get(eventId);
  if (decision === undefined) {
    fail(`event "${eventId}" has no current decision — nothing was suppressed`);
  }

  // Run the core feedback loop: undo the decision, auto-tighten the offending
  // rule (urgent titles excluded, priority bumped), and report threshold drift.
  const result = markMissed(eventId, {
    events,
    ruleFile: loadRuleFile(),
    currentDecision: decision,
    undoDecision: (id) => decisionStore.undo(id),
    feedback: feedbackStore,
    backtestOptions: { now: clock.now() },
  });
  saveRuleFile(result.ruleFile);

  const drift =
    result.drift === null
      ? "n/a"
      : `${result.drift >= 0 ? "+" : ""}${result.drift.toFixed(2)}`;
  console.log(
    `marked ${eventId} as missed: undid decision ${result.undoneDecision.id} ` +
      `(${result.undoneDecision.action})` +
      (result.tightenedRule === null
        ? " — rule could not be tightened further (max tightenings reached)"
        : ` and tightened rule → ${result.tightenedRule.id} (priority ${result.tightenedRule.priority})`) +
      `; risk drift ${drift}` +
      (result.stillRisky ? " — WARNING: still above the review threshold" : ""),
  );
}

function cmdUndo(args: Args): void {
  const decisionId = args.positional[0];
  if (decisionId === undefined) {
    fail("usage: ledger undo <decisionId>");
  }
  const entry = decisionStore.undo(decisionId);
  console.log(`undid ${decisionId} (appended undo entry ${entry.id}) — decision reverted`);
}

function cmdExport(): void {
  const { events, corrupt } = logStore.replay();
  const decisions = decisionStore.replay();
  const file = loadRuleFile();
  const out = join(DATA_DIR, "export.json");
  ensureDataDir();
  writeFileSync(
    out,
    JSON.stringify(
      {
        exportedAt: fmtTs(clock.now()),
        events,
        corruptLines: corrupt,
        decisions: decisions.entries,
        currentDecisions: [...decisions.current.entries()].map(([eventId, d]) => ({
          ...d,
          eventId,
        })),
        rules: file.rules,
      },
      null,
      2,
    ) + "\n",
  );
  console.log(
    `exported ${events.length} event(s), ${decisions.entries.length} decision entr(ies), ` +
      `${file.rules.length} rule(s) → ${out}`,
  );
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

const USAGE = `PingLedger CLI

Usage: ledger <command> [options]

Commands:
  record  --app A --sender S --title T [--body B] [--task X]   record one interrupt
  record-stdin                                                 read JSONL events from stdin until EOF
  task    start <desc> | stop | show                           manage the active task
  clusters [--limit N]                                         list cluster cards
  propose --cluster <key> --action <a> [--name N]              forge + backtest a rule
  apply [--force] [--enforce]                                  apply rules, record decisions
  digest [--format md|csv]                                     export deferred items
  missed  --event <id>                                         mark a suppressed item important
  undo    <decisionId>                                         reverse a decision
  export                                                       dump events+decisions+rules

All data lives in ./data (portable, append-only JSONL).
\`apply --enforce\` also hands every decision to the OS RuleHost (macOS Focus
via Shortcuts, Linux KDE DND via gdbus, Windows registry flag).`;

function main(): void {
  const argv = process.argv.slice(2);
  const command = argv[0];
  const args = parseArgs(argv.slice(1));
  switch (command) {
    case "record":
      cmdRecord(args);
      break;
    case "record-stdin":
      cmdRecordStdin();
      break;
    case "task":
      cmdTask(args);
      break;
    case "clusters":
      cmdClusters(args);
      break;
    case "propose":
      cmdPropose(args);
      break;
    case "apply":
      cmdApply(args);
      break;
    case "digest":
      cmdDigest(args);
      break;
    case "missed":
      cmdMissed(args);
      break;
    case "undo":
      cmdUndo(args);
      break;
    case "export":
      cmdExport();
      break;
    case undefined:
    case "help":
    case "--help":
      console.log(USAGE);
      break;
    default:
      console.error(`unknown command "${command}"\n`);
      console.log(USAGE);
      process.exit(1);
  }
}

main();