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

// ---------------------------------------------------------------------------
// 4. plugin.manifest.json exists, is valid JSON, and has required fields.
// ---------------------------------------------------------------------------
const manifestPath = join(root, "plugin.manifest.json");
let manifest = null;
try {
  manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  check("plugin.manifest.json exists and is valid JSON", true);
} catch (err) {
  check(`plugin.manifest.json exists and is valid JSON (${err.message})`, false);
}
if (manifest) {
  const REQUIRED_MANIFEST_FIELDS = ["name", "version", "entry", "ports", "permissions", "viewModels"];
  for (const field of REQUIRED_MANIFEST_FIELDS) {
    const value = manifest[field];
    const ok =
      value !== undefined &&
      value !== null &&
      value !== "" &&
      (!Array.isArray(value) || value.length > 0);
    check(`manifest field present: ${field}`, ok);
  }
}

// ---------------------------------------------------------------------------
// 5. README has no angle-bracket placeholder patterns like <ts-resolve loader>.
//    (Skips fenced code blocks and inline code spans, where angle brackets are
//    legitimate shell syntax such as <id> in usage examples.)
// ---------------------------------------------------------------------------
const placeholderHits = [];
{
  let inFence = false;
  readme.split("\n").forEach((line, i) => {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      return;
    }
    if (inFence) return;
    // Strip inline code spans before scanning.
    const stripped = line.replace(/`[^`]*`/g, "");
    const match = stripped.match(/<[a-z][a-z0-9-]*(?: [^<>]*)?>/i);
    if (match) placeholderHits.push(`line ${i + 1}: ${match[0]}`);
  });
}
check(
  `no angle-bracket placeholders in README prose${placeholderHits.length ? ` (${placeholderHits.join("; ")})` : ""}`,
  placeholderHits.length === 0,
);

// ---------------------------------------------------------------------------
// 6. A Windows section heading exists in README.
// ---------------------------------------------------------------------------
check("README has a Windows section heading", /^#{1,3} .*Windows/m.test(readme));

console.log("");
if (failures > 0) {
  console.error(`docs:check FAILED — ${failures} of ${checks} checks failed`);
  process.exit(1);
}
console.log(`docs:check PASSED — ${checks} checks`);