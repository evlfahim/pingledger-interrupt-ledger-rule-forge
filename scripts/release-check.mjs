#!/usr/bin/env node
/**
 * Release-hygiene check (`pnpm release:check`).
 *
 * Verifies the portability and release artifacts borrowed from the ICMP
 * PingLedger:
 *
 *   1. THIRD-PARTY-NOTICES.md exists at the repo root and is non-empty.
 *   2. docs/compatibility.md exists and documents the schema-migration policy
 *      (mentions the schema versions, the JSONL log, rules.json and the
 *      rebuildable SQLite index).
 *   3. The CLI keeps all state in a single portable `data/` folder (no state
 *      paths outside ./data in the CLI source).
 *   4. `data/` is gitignored (local data is never committed).
 *   5. `release/` is gitignored (packaged zips are never committed).
 *   6. Packaging works end-to-end: `pnpm release` produces
 *      release/pingledger-<version>.zip, the zip contains the required files,
 *      and release/SHA256SUMS matches a freshly computed SHA256 of the zip.
 *   7. The zip unzips into a self-contained folder that runs the CLI from a
 *      fresh directory (smoke: `ledger clusters` exits 0 and creates ./data).
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

let failures = 0;
function check(name, cond, detail = "") {
  if (cond) {
    console.log(`  ok  ${name}`);
  } else {
    failures += 1;
    console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

// 1. THIRD-PARTY-NOTICES.md.
const noticesPath = join(repoRoot, "THIRD-PARTY-NOTICES.md");
check("THIRD-PARTY-NOTICES.md exists", existsSync(noticesPath));
if (existsSync(noticesPath)) {
  const notices = readFileSync(noticesPath, "utf8");
  check("THIRD-PARTY-NOTICES.md is non-empty", notices.trim().length > 100);
  check("THIRD-PARTY-NOTICES.md lists runtime deps", notices.includes("esbuild"));
}

// 2. docs/compatibility.md.
const compatPath = join(repoRoot, "docs", "compatibility.md");
check("docs/compatibility.md exists", existsSync(compatPath));
if (existsSync(compatPath)) {
  const compat = readFileSync(compatPath, "utf8");
  check("compatibility.md documents schema versions", /schema version/i.test(compat));
  check("compatibility.md covers events.jsonl", compat.includes("events.jsonl"));
  check("compatibility.md covers rules.json", compat.includes("rules.json"));
  check("compatibility.md covers the SQLite index", compat.includes("SQLite"));
  check("compatibility.md states a migration policy", /migrat/i.test(compat));
}

// 3. Single-folder data/: CLI state paths must all live under ./data.
const cliSrc = readFileSync(join(repoRoot, "apps", "cli", "src", "index.ts"), "utf8");
check("CLI writes to a single ./data folder", cliSrc.includes('join(process.cwd(), "data")'));
const stateFiles = ["events.jsonl", "decisions.jsonl", "rules.json", "task.json"];
check("CLI state files all under data/", stateFiles.every((f) => cliSrc.includes(`"${f}"`)));

// 4./5. Gitignore hygiene.
const gitignore = readFileSync(join(repoRoot, ".gitignore"), "utf8");
check("data/ is gitignored", /^data\/$/m.test(gitignore));
check("release/ is gitignored", /^release\/$/m.test(gitignore));

// 5b. No local data or build artifacts are actually tracked by git.
//     (A gitignore rule only helps for untracked files; anything already
//     committed stays tracked. Assert the index is genuinely clean of them.)
const tracked = spawnSync("git", ["ls-files"], { cwd: repoRoot, encoding: "utf8" });
check("git ls-files runs", tracked.status === 0, tracked.stderr);
const trackedFiles = (tracked.stdout || "").split("\n").filter(Boolean);
const trackedArtifacts = trackedFiles.filter(
  (f) =>
    // local ledger data (any data/ folder anywhere in the repo)
    /(^|\/)data\//.test(f) ||
    // packaged releases and staging output
    /^release\//.test(f) ||
    // packaged apps / installers
    /\.(AppImage|deb|rpm|exe|msi|dmg|vsix|zip)$/i.test(f),
);
check(
  "no local data or build artifacts are tracked",
  trackedArtifacts.length === 0,
  trackedArtifacts.join(", "),
);

// 6. Package + checksum.
const pkg = spawnSync("node", [join(repoRoot, "scripts", "release.mjs")], {
  cwd: repoRoot,
  encoding: "utf8",
});
check("pnpm release (scripts/release.mjs) exits 0", pkg.status === 0, pkg.stdout + pkg.stderr);

const rootPkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
const zipName = `pingledger-${rootPkg.version}.zip`;
const zipPath = join(repoRoot, "release", zipName);
check("release zip exists", existsSync(zipPath));

const sumsPath = join(repoRoot, "release", "SHA256SUMS");
check("SHA256SUMS exists", existsSync(sumsPath));
if (existsSync(sumsPath) && existsSync(zipPath)) {
  const recorded = readFileSync(sumsPath, "utf8").trim().split(/\s+/)[0];
  const actual = createHash("sha256").update(readFileSync(zipPath)).digest("hex");
  check("SHA256SUMS matches the zip", recorded === actual, `recorded ${recorded}, actual ${actual}`);
}

// Zip contents: required portable files present.
const listing = spawnSync("unzip", ["-Z1", zipPath], { encoding: "utf8" });
const entries = new Set((listing.stdout || "").split("\n").filter(Boolean));
const required = [
  `pingledger/README.md`,
  `pingledger/THIRD-PARTY-NOTICES.md`,
  `pingledger/docs/compatibility.md`,
  `pingledger/apps/cli/src/index.ts`,
  `pingledger/packages/core/src/index.ts`,
  `pingledger/scripts/ts-resolve.mjs`,
  `pingledger/data/.gitkeep`,
];
for (const f of required) {
  check(`zip contains ${f}`, entries.has(f));
}

// 7. Unzip smoke test: the unzipped folder runs the CLI from a fresh cwd.
const tmp = mkdtempSync(join(tmpdir(), "pingledger-release-"));
try {
  const unz = spawnSync("unzip", ["-q", zipPath, "-d", tmp], { encoding: "utf8" });
  check("zip unzips cleanly", unz.status === 0, unz.stderr);
  const appDir = join(tmp, "pingledger");
  const runDir = join(tmp, "run");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, ".keep"), "");
  const cli = spawnSync(
    process.execPath,
    [
      "--experimental-transform-types",
      "--import",
      `data:text/javascript,import{register}from"node:module";import{pathToFileURL}from"node:url";register(${JSON.stringify(join(appDir, "scripts", "ts-resolve.mjs"))},pathToFileURL("./"));`,
      join(appDir, "apps", "cli", "src", "index.ts"),
      "clusters",
    ],
    { cwd: runDir, encoding: "utf8" },
  );
  check("unzipped CLI runs (clusters exits 0)", cli.status === 0, (cli.stdout + cli.stderr).slice(0, 400));
  check("unzipped CLI creates ./data", existsSync(join(runDir, "data")));
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

if (failures > 0) {
  console.error(`\nrelease:check FAILED: ${failures} check(s)`);
  process.exit(1);
}
console.log("\nrelease:check PASSED");