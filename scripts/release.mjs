#!/usr/bin/env node
/**
 * PingLedger release packager (`pnpm release`).
 *
 * Builds a portable single-folder release zip:
 *
 *   release/pingledger-<version>.zip
 *     pingledger/
 *       README.md
 *       THIRD-PARTY-NOTICES.md
 *       docs/compatibility.md
 *       package.json            (root manifest, for version lookup)
 *       packages/core/src/**    (pure ESM core — the plugin bundle source)
 *       apps/cli/src/**         (the ledger CLI)
 *       apps/web/src/**         (the web UI + local server)
 *       apps/ext/src/**         (the MV3 extension skeleton)
 *       scripts/ts-resolve.mjs  (TS loader used to run from source)
 *       data/                   (empty placeholder — created next to the app)
 *
 * The zip is never committed (release/ is gitignored). After packaging, the
 * script writes `release/SHA256SUMS` with the SHA256 of the zip and prints it.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const releaseDir = join(repoRoot, "release");
const stageDir = join(releaseDir, "stage", "pingledger");

const rootPkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
const version = rootPkg.version;
const zipName = `pingledger-${version}.zip`;
const zipPath = join(releaseDir, zipName);

// ---------------------------------------------------------------------------
// Stage the portable folder.
// ---------------------------------------------------------------------------

function copyRecursive(src, dest) {
  mkdirSync(dest, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const s = join(src, entry.name);
    const d = join(dest, entry.name);
    if (entry.isDirectory()) copyRecursive(s, d);
    else if (entry.isFile()) writeFileSync(d, readFileSync(s));
  }
}

function copyFile(src, dest) {
  mkdirSync(join(dest, ".."), { recursive: true });
  writeFileSync(dest, readFileSync(src));
}

rmSync(releaseDir, { recursive: true, force: true });
mkdirSync(stageDir, { recursive: true });

// Top-level docs + manifest.
for (const f of ["README.md", "THIRD-PARTY-NOTICES.md"]) {
  copyFile(join(repoRoot, f), join(stageDir, f));
}
copyFile(join(repoRoot, "package.json"), join(stageDir, "package.json"));

// docs/compatibility.md (schema-migration policy).
copyFile(join(repoRoot, "docs", "compatibility.md"), join(stageDir, "docs", "compatibility.md"));

// Source trees (no node_modules, no dist — the release is source-portable and
// runs from source with node --experimental-transform-types).
for (const dir of ["packages/core/src", "apps/cli/src", "apps/web/src", "apps/ext/src"]) {
  copyRecursive(join(repoRoot, dir), join(stageDir, dir));
}
// Workspace manifests so `@pingledger/core` resolves inside the unzipped
// folder: we create node_modules/@pingledger/core as a symlink to
// ../../packages/core (the same layout pnpm produces in the repo). If the
// platform cannot do symlinks, fall back to a real directory copy.
mkdirSync(join(stageDir, "node_modules", "@pingledger"), { recursive: true });
const coreLink = join(stageDir, "node_modules", "@pingledger", "core");
if (existsSync(coreLink)) rmSync(coreLink, { recursive: true, force: true });
const ln = spawnSync("ln", ["-s", "../../packages/core", coreLink]);
if (ln.status !== 0 || !existsSync(join(coreLink, "package.json"))) {
  rmSync(coreLink, { recursive: true, force: true });
  copyRecursive(join(repoRoot, "packages", "core", "src"), join(coreLink, "src"));
  copyFile(join(repoRoot, "packages", "core", "package.json"), join(coreLink, "package.json"));
}
// Node refuses to strip types for files under node_modules, so the packaged
// core must ship as plain JS: bundle it with esbuild and point the package
// "exports" at the bundle.
const coreDist = join(stageDir, "node_modules", "@pingledger", "core", "dist");
mkdirSync(coreDist, { recursive: true });
const bundle = await import("esbuild");
await bundle.build({
  entryPoints: [join(repoRoot, "packages", "core", "src", "index.ts")],
  bundle: true,
  format: "esm",
  platform: "neutral",
  outfile: join(coreDist, "core.mjs"),
  logLevel: "warning",
});
const corePkgPath = join(coreLink, "package.json");
const corePkg = JSON.parse(readFileSync(corePkgPath, "utf8"));
corePkg.main = "./dist/core.mjs";
corePkg.exports = { ".": "./dist/core.mjs" };
delete corePkg.scripts;
writeFileSync(corePkgPath, JSON.stringify(corePkg, null, 2) + "\n");
// Also ship the workspace manifests (package.json is already copied above).
for (const pkgPath of [
  "pnpm-workspace.yaml",
  "packages/core/package.json",
  "apps/cli/package.json",
  "apps/web/package.json",
  "apps/ext/package.json",
]) {
  copyFile(join(repoRoot, pkgPath), join(stageDir, pkgPath));
}
copyFile(join(repoRoot, "scripts", "ts-resolve.mjs"), join(stageDir, "scripts", "ts-resolve.mjs"));

// Single-folder data placeholder: unzip anywhere writable, data/ lives next to it.
mkdirSync(join(stageDir, "data"), { recursive: true });
writeFileSync(join(stageDir, "data", ".gitkeep"), "");

// ---------------------------------------------------------------------------
// Zip it (python3 stdlib zipfile — no native deps).
// ---------------------------------------------------------------------------

const pyScript = `
import os, sys, zipfile, stat
stage, out = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    for root, dirs, files in os.walk(stage):
        for name in sorted(files) + sorted(dirs):
            full = os.path.join(root, name)
            rel = os.path.relpath(full, os.path.dirname(stage))
            if os.path.islink(full):
                zi = zipfile.ZipInfo(rel + "/")
                zi.create_system = 3
                zi.external_attr = (stat.S_IFLNK | 0o777) << 16
                z.writestr(zi, os.readlink(full))
            elif os.path.isdir(full):
                z.writestr(rel + "/", b"")
            else:
                z.write(full, rel)
`;
const py = spawnSync("python3", ["-c", pyScript, stageDir, zipPath], { encoding: "utf8" });
if (py.status !== 0) {
  console.error(py.stderr || "python3 zip failed");
  process.exit(1);
}

// ---------------------------------------------------------------------------
// SHA256 of the packaged zip.
// ---------------------------------------------------------------------------

const sha256 = createHash("sha256").update(readFileSync(zipPath)).digest("hex");
writeFileSync(join(releaseDir, "SHA256SUMS"), `${sha256}  ${zipName}\n`);

const sizeKb = (statSync(zipPath).size / 1024).toFixed(1);
console.log(`packaged ${zipName} (${sizeKb} KB)`);
console.log(`sha256: ${sha256}`);
console.log(`checksums: release/SHA256SUMS`);