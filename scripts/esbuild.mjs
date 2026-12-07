/**
 * Root esbuild config: bundles each app's entry against the core.
 * Run via `pnpm build` (node scripts/esbuild.mjs).
 */
import { build } from "esbuild";
import { copyFile } from "node:fs/promises";

const targets = [
  { entry: "apps/web/src/main.ts", outfile: "apps/web/dist/web.js", platform: "browser" },
  { entry: "apps/ext/src/background.ts", outfile: "apps/ext/dist/background.js", platform: "browser" },
  { entry: "packages/core/src/index.ts", outfile: "packages/core/dist/core.mjs", platform: "neutral" },
];

for (const t of targets) {
  await build({
    entryPoints: [t.entry],
    bundle: true,
    format: "esm",
    platform: t.platform,
    outfile: t.outfile,
    sourcemap: true,
    logLevel: "warning",
  });
  console.log(`built ${t.outfile}`);
}

await copyFile("apps/ext/src/manifest.json", "apps/ext/dist/manifest.json");
console.log("built apps/ext/dist/manifest.json");