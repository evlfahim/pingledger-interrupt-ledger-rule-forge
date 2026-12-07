import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  fingerprint,
  fnv1a32,
  normalizeDetail,
  normalizeText,
  tokenize,
  FINGERPRINT_VERSION,
} from "@pingledger/core";

const HERE = dirname(fileURLToPath(import.meta.url));
const GOLDEN_PATH = join(HERE, "golden", "normalize.golden.json");

/**
 * Golden-file cases: raw notification text -> expected normalized form,
 * tokens and fingerprint. The fingerprint is the whole point: texts that
 * differ only in numbers, ids, paths, hashes or emoji MUST share one
 * fingerprint, and texts that differ in words MUST NOT.
 */
const CASES: { name: string; input: string; normalized: string; tokens: string[] }[] = [
  {
    name: "counter-variants collapse",
    input: "3 new mentions",
    normalized: "new mentions",
    tokens: ["new", "mentions"],
  },
  {
    name: "different counter, same fingerprint",
    input: "17 new mentions",
    normalized: "new mentions",
    tokens: ["new", "mentions"],
  },
  {
    name: "emoji + counter + channel suffix collapse",
    input: "✅ 3 new mentions in #general",
    normalized: "new mentions in general",
    tokens: ["new", "mentions", "in", "general"],
  },
  {
    name: "thousands-separated counter",
    input: "You have 1,204 unread messages",
    normalized: "you have unread messages",
    tokens: ["you", "have", "unread", "messages"],
  },
  {
    name: "uuid stripped",
    input: "Task abc12345-6789-4abc-8def-0123456789ab assigned to you",
    normalized: "task assigned to you",
    tokens: ["task", "assigned", "to", "you"],
  },
  {
    name: "hex hash stripped",
    input: "Build passed on commit 9f2c7ab1d3e4f5a6b7c8",
    normalized: "build passed on commit",
    tokens: ["build", "passed", "on", "commit"],
  },
  {
    name: "unix path stripped",
    input: "Saved to /Users/jane/reports/q3/final.pdf",
    normalized: "saved to",
    tokens: ["saved", "to"],
  },
  {
    name: "windows path stripped",
    input: "Opened C:\\Users\\Jane\\Desktop\\notes.txt",
    normalized: "opened",
    tokens: ["opened"],
  },
  {
    name: "url stripped",
    input: "See https://example.com/deep/link?x=1 for details",
    normalized: "see for details",
    tokens: ["see", "for", "details"],
  },
  {
    name: "case and punctuation insensitive",
    input: "URGENT: meeting moved!!",
    normalized: "urgent meeting moved",
    tokens: ["urgent", "meeting", "moved"],
  },
  {
    name: "pure emoji normalizes to empty",
    input: "🎉🚀✨",
    normalized: "",
    tokens: [],
  },
  {
    name: "different words keep different fingerprints",
    input: "2 new mentions",
    normalized: "new mentions",
    tokens: ["new", "mentions"],
  },
];

interface GoldenEntry {
  name: string;
  input: string;
  normalized: string;
  tokens: string[];
  fingerprint: string;
}

function buildGolden(): GoldenEntry[] {
  return CASES.map((c) => ({
    name: c.name,
    input: c.input,
    normalized: c.normalized,
    tokens: c.tokens,
    fingerprint: fingerprint(c.input),
  }));
}

function loadGolden(): GoldenEntry[] {
  if (process.env["GOLDEN_UPDATE"] === "1") {
    mkdirSync(dirname(GOLDEN_PATH), { recursive: true });
    const entries = buildGolden();
    writeFileSync(GOLDEN_PATH, JSON.stringify(entries, null, 2) + "\n", "utf8");
    return entries;
  }
  return JSON.parse(readFileSync(GOLDEN_PATH, "utf8")) as GoldenEntry[];
}

describe("normalizeText", () => {
  it("matches golden-file expectations for every case", () => {
    for (const entry of loadGolden()) {
      expect(normalizeText(entry.input), entry.name).toBe(entry.normalized);
    }
  });

  it("tokenizes consistently with normalizeText", () => {
    for (const entry of loadGolden()) {
      expect(tokenize(entry.input), entry.name).toEqual(entry.tokens);
    }
  });

  it("produces stable fingerprints matching the golden file", () => {
    for (const entry of loadGolden()) {
      expect(fingerprint(entry.input), entry.name).toBe(entry.fingerprint);
    }
  });

  it("collapses counter/uuid/hash/path/emoji variants into one fingerprint", () => {
    const variants = [
      "3 new mentions",
      "17 new mentions",
      "✅ 3 new mentions",
      "abc12345-6789-4abc-8def-0123456789ab new mentions",
      "9f2c7ab1d3e4f5a6b7c8 new mentions",
      "new mentions /Users/jane",
      "🎉 new mentions 🚀",
    ];
    const fps = new Set(variants.map((v) => fingerprint(v)));
    expect(fps.size).toBe(1);
  });

  it("keeps distinct word content on distinct fingerprints", () => {
    expect(fingerprint("2 new mentions")).not.toBe(fingerprint("3 new replies"));
  });

  it("normalizeDetail exposes input, normalized, tokens and fingerprint", () => {
    const d = normalizeDetail("3 new mentions");
    expect(d.input).toBe("3 new mentions");
    expect(d.normalized).toBe("new mentions");
    expect(d.tokens).toEqual(["new", "mentions"]);
    expect(d.fingerprint).toBe(`fp${FINGERPRINT_VERSION}-${fnv1a32("new mentions")}`);
  });

  it("fingerprints are deterministic across repeated calls", () => {
    expect(fingerprint("3 new mentions")).toBe(fingerprint("3 new mentions"));
  });
});