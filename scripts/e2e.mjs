#!/usr/bin/env node
/**
 * E2E check for the PingLedger CLI (`pnpm e2e`).
 *
 * Runs the real CLI as a child process inside a fresh temp directory (created
 * in the OS temp folder and deleted afterwards), exercising the full flow:
 *
 *   seed events → cluster → propose a rule (backtested) → apply → digest
 *
 * and asserts a digest file exists and contains the deferred items. Also
 * exercises task stamping, missed-feedback, undo and export.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const cliEntry = join(repoRoot, "apps", "cli", "src", "index.ts");

let failures = 0;
function check(name, cond, detail = "") {
  if (cond) {
    console.log(`  ok  ${name}`);
  } else {
    failures += 1;
    console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function run(cwd, args) {
  const res = spawnSync(
    process.execPath,
    ["--experimental-transform-types", "--import", `data:text/javascript,import{register}from"node:module";import{pathToFileURL}from"node:url";register(${JSON.stringify(fileURLToPath(new URL("ts-resolve.mjs", import.meta.url)))},pathToFileURL("./"));`, cliEntry, ...args],
    { cwd, encoding: "utf8" },
  );
  if (res.error) throw res.error;
  return { code: res.status ?? 1, out: res.stdout + res.stderr };
}

const tmp = mkdtempSync(join(tmpdir(), "pingledger-e2e-"));

try {
  console.log(`e2e sandbox: ${tmp}`);

  // 1. Seed events (with a task running).
  let r = run(tmp, ["task", "start", "write Q3 report"]);
  check("task start exits 0", r.code === 0, r.out);
  check("task start output", r.out.includes("task started"), r.out);

  const seeds = [
    ["Slack", "#general", "3 new mentions"],
    ["Slack", "#general", "17 new mentions"],
    ["Slack", "#general", "2 new mentions"],
    ["Slack", "#general", "5 new mentions"],
    ["Mail", "boss@corp.example", "URGENT: deadline moved"],
    ["Calendar", "standup", "standup in 5 minutes"],
  ];
  for (const [app, sender, title] of seeds) {
    r = run(tmp, ["record", "--app", app, "--sender", sender, "--title", title]);
    check(`record ${app}/${sender}`, r.code === 0 && r.out.includes("recorded"), r.out);
  }

  // Task stamping: the recorded events must carry the active task.
  const eventsFile = join(tmp, "data", "events.jsonl");
  check("events.jsonl exists", existsSync(eventsFile));
  const eventLines = readFileSync(eventsFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  check("6 events recorded", eventLines.length === 6);
  check("events stamped with task", eventLines.every((e) => e.task === "write Q3 report"));

  // 2. Clusters.
  r = run(tmp, ["clusters"]);
  check("clusters exits 0", r.code === 0, r.out);
  check("clusters reports 3 clusters", r.out.includes("3 clusters"), r.out);
  const slackLine = r.out.split("\n").find((l) => l.includes("Slack"));
  check("slack cluster has 4 events", slackLine !== undefined && slackLine.includes("4 events"), r.out);

  // Extract the Slack cluster key from the output.
  const keyMatch = /Slack \/ #general —/.exec(r.out);
  const keyLine = r.out.split("\n").find((l) => l.includes("Slack"));
  const clusterKey = keyLine?.match(/^\s*\[([^\]]+)\]/)?.[1];
  check("cluster key parsed", clusterKey !== undefined, r.out);

  // 3. Propose (must backtest and write rules.json).
  r = run(tmp, ["propose", "--cluster", clusterKey, "--action", "defer", "--name", "Digest Slack general"]);
  check("propose exits 0", r.code === 0, r.out);
  check("propose backtests", r.out.includes("backtest:"), r.out);
  check("rules.json written", existsSync(join(tmp, "data", "rules.json")));

  // 4. Apply — records suppression decisions.
  r = run(tmp, ["apply"]);
  check("apply exits 0", r.code === 0, r.out);
  check("apply records decisions", r.out.includes("recorded 4 suppression decision"), r.out);
  check("decisions.jsonl exists", existsSync(join(tmp, "data", "decisions.jsonl")));

  // 5. Digest — must produce a file with the deferred items.
  r = run(tmp, ["digest"]);
  check("digest exits 0", r.code === 0, r.out);
  const digestFiles = readdirSync(join(tmp, "data")).filter((f) => f.startsWith("digest-") && f.endsWith(".md"));
  check("digest file exists", digestFiles.length === 1, `found: ${digestFiles.join(", ")}`);
  if (digestFiles.length > 0) {
    const digestText = readFileSync(join(tmp, "data", digestFiles[0]), "utf8");
    check("digest mentions Slack", digestText.includes("Slack"), digestText);
    check("digest lists deferred titles", digestText.includes("new mentions"), digestText);
  }

  // CSV digest too.
  r = run(tmp, ["digest", "--format", "csv"]);
  check("csv digest exits 0", r.code === 0, r.out);
  const csvFiles = readdirSync(join(tmp, "data")).filter((f) => f.startsWith("digest-") && f.endsWith(".csv"));
  check("csv digest file exists", csvFiles.length === 1);

  // 6. Missed feedback: mark one suppressed event important.
  const decisionLines = readFileSync(join(tmp, "data", "decisions.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  const firstDecision = decisionLines.find((e) => e.kind === "decide");
  r = run(tmp, ["missed", "--event", firstDecision.eventId]);
  check("missed exits 0", r.code === 0, r.out);
  check("missed tightens rule", r.out.includes("tightened rule"), r.out);
  check("missed reports risk drift", r.out.includes("risk drift"), r.out);
  check("feedback.jsonl exists", existsSync(join(tmp, "data", "feedback.jsonl")));
  const feedbackLines = readFileSync(join(tmp, "data", "feedback.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  check("feedback entry recorded", feedbackLines.length === 1 && feedbackLines[0].eventId === firstDecision.eventId, JSON.stringify(feedbackLines));
  const rulesAfterMiss = JSON.parse(readFileSync(join(tmp, "data", "rules.json"), "utf8"));
  check("rule was re-forged with -t1 suffix", rulesAfterMiss.rules.some((r) => r.id.endsWith("-t1")), JSON.stringify(rulesAfterMiss.rules.map((r) => r.id)));

  // 7. Undo the remaining decision.
  const remaining = decisionLines.filter((e) => e.kind === "decide" && e.id !== firstDecision.id);
  r = run(tmp, ["undo", remaining[0].id]);
  check("undo exits 0", r.code === 0, r.out);
  check("undo output", r.out.includes("reverted"), r.out);

  // 8. Export.
  r = run(tmp, ["export"]);
  check("export exits 0", r.code === 0, r.out);
  const exportPath = join(tmp, "data", "export.json");
  check("export.json exists", existsSync(exportPath));
  if (existsSync(exportPath)) {
    const dump = JSON.parse(readFileSync(exportPath, "utf8"));
    check("export has 6 events", dump.events.length === 6);
    check("export has rules", dump.rules.length === 1);
  }

  // 9. Task stop.
  r = run(tmp, ["task", "stop"]);
  check("task stop exits 0", r.code === 0, r.out);

  // 10. End-to-end suppression: a forged rule suppresses a matching seeded
  //     event, and undo restores it (no current decision = allowed by default).
  //
  //     A fresh sandbox keeps this assertion independent of the priority
  //     bump the `missed` step gave the earlier defer rule.
  const tmp2 = mkdtempSync(join(tmpdir(), "pingledger-e2e2-"));
  try {
    const seeds2 = [
      ["Slack", "#general", "3 new mentions"],
      ["Slack", "#general", "17 new mentions"],
      ["Mail", "boss@corp.example", "URGENT: deadline moved"],
    ];
    for (const [app, sender, title] of seeds2) {
      r = run(tmp2, ["record", "--app", app, "--sender", sender, "--title", title]);
      check(`seed2 record ${app}/${sender}`, r.code === 0 && r.out.includes("recorded"), r.out);
    }
    const eventsFile2 = join(tmp2, "data", "events.jsonl");
    const eventLines2 = readFileSync(eventsFile2, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const slackEvent2 = eventLines2.find((e) => e.app === "Slack" && e.sender === "#general");
    check("seed2 slack event found", slackEvent2 !== undefined);

    r = run(tmp2, ["clusters"]);
    check("seed2 clusters exits 0", r.code === 0, r.out);
    const keyLine2 = r.out.split("\n").find((l) => l.includes("Slack"));
    const clusterKey2 = keyLine2?.match(/^\s*\[([^\]]+)\]/)?.[1];
    check("seed2 cluster key parsed", clusterKey2 !== undefined, r.out);

    // Forge the rule (propose backtests it, apply records the decisions).
    r = run(tmp2, ["propose", "--cluster", clusterKey2, "--action", "mute", "--name", "Mute Slack general (e2e)"]);
    check("seed2 mute propose exits 0", r.code === 0, r.out);
    r = run(tmp2, ["apply"]);
    check("seed2 mute apply exits 0", r.code === 0, r.out);
    check("seed2 apply suppressed both slack events", r.out.includes("recorded 2 suppression decision"), r.out);

    r = run(tmp2, ["export"]);
    check("seed2 export exits 0", r.code === 0, r.out);
    let dump = JSON.parse(readFileSync(join(tmp2, "data", "export.json"), "utf8"));
    let slackDecision = dump.currentDecisions.find((d) => d.eventId === slackEvent2.id);
    check("slack event suppressed by forged rule", slackDecision !== undefined && slackDecision.action === "mute", JSON.stringify(slackDecision));
    check("suppression names the forged rule", slackDecision !== undefined && /Mute Slack general \(e2e\)/.test(slackDecision.reason), slackDecision?.reason ?? "");
    const mailDecision = dump.currentDecisions.find((d) => d.eventId === eventLines2.find((e) => e.app === "Mail").id);
    check("non-matching mail event untouched", mailDecision === undefined, JSON.stringify(mailDecision));

    // Undo restores the original state: the event is allowed by default again.
    r = run(tmp2, ["undo", slackDecision.id]);
    check("undo of suppression exits 0", r.code === 0, r.out);
    check("undo output confirms revert", r.out.includes("reverted"), r.out);
    r = run(tmp2, ["export"]);
    check("seed2 re-export exits 0", r.code === 0, r.out);
    dump = JSON.parse(readFileSync(join(tmp2, "data", "export.json"), "utf8"));
    slackDecision = dump.currentDecisions.find((d) => d.eventId === slackEvent2.id);
    check("undo restored the slack event to allowed", slackDecision === undefined, JSON.stringify(slackDecision));
  } finally {
    rmSync(tmp2, { recursive: true, force: true });
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

if (failures > 0) {
  console.error(`\ne2e FAILED: ${failures} check(s)`);
  process.exit(1);
}
console.log("\ne2e PASSED");