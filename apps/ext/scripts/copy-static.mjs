import { copyFile } from "node:fs/promises";

await copyFile("src/manifest.json", "dist/manifest.json");