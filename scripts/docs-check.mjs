/**
 * docs:check — verifies README.md covers every required section and that no
 * code fence is truncated (every ``` opener has a matching closer).
 *
 * Run: pnpm docs:check
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const readmePath = join(root, "README.md");
const readme = readFileSync(readmePath, "utf8");

let failures = 0;
let checks = 0;

function check(label, ok) {
  checks += 1;
  if (ok) {
    console.log(`  ok   ${label}`);
  } else {
    failures += 1;
    console.error(`  FAIL ${label}`);
  }
}

// ---------------------------------------------------------------------------
// 1. Required sections (headings, case-insensitive substring match)
// ---------------------------------------------------------------------------
const REQUIRED_SECTIONS = [
  "Quick start",
  "Running the CLI",
  "Per-OS capture setup",
  "Rule examples",
  "Plugin contract",
  "Swapping the ports",
];
for (const section of REQUIRED_SECTIONS) {
  const heading = new RegExp(`^#{1,3} .*${section.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "im");
  check(`section present: ${section}`, heading.test(readme));
}

// ---------------------------------------------------------------------------
// 2. No truncated code fences: every ``` line must pair up.
// ---------------------------------------------------------------------------
const fenceLines = readme.split("\n").filter((line) => /^\s*```/.test(line));
check(
  `code fences balanced (${fenceLines.length} fence lines)`,
  fenceLines.length % 2 === 0 && fenceLines.length >= 8,
);
// Also: the file must not end mid-fence.
const trimmed = readme.trimEnd();
check("README does not end inside a code fence", !trimmed.endsWith("```") || fenceLines.length % 2 === 0);

// ---------------------------------------------------------------------------
// 3. Content spot-checks: the sections must actually say something useful.
// ---------------------------------------------------------------------------
check("mentions pnpm install", /pnpm install/.test(readme));
check("mentions pnpm test", /pnpm test/.test(readme));
check("mentions ledger record", /ledger record/.test(readme));
check("mentions macOS capture setup", /macOS/i.test(readme));
check("mentions Linux capture setup", /Linux/i.test(readme));
check("mentions Windows capture setup", /Windows/i.test(readme));
check("mentions a rule JSON example", /"action"\s*:/.test(readme) && /"match"\s*:/.test(readme));
check("mentions plugin.manifest.json", /plugin\.manifest\.json/.test(readme));
check("mentions Store port", /\bStore\b/.test(readme));
check("mentions CaptureAdapter port", /CaptureAdapter/.test(readme));
check("mentions UI swap", /LedgerApi|UI/i.test(readme));

console.log("");
if (failures > 0) {
  console.error(`docs:check FAILED — ${failures} of ${checks} checks failed`);
  process.exit(1);
}
console.log(`docs:check PASSED — ${checks} checks`);