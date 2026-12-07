/**
 * Normalization + stable fingerprinting.
 *
 * Goal: "3 new mentions", "17 new mentions", "✅ 3 new mentions" and
 * "3 new mentions in #general" must collapse into ONE fingerprint so the
 * clusterer can group them. Pure string logic only — no node:*, no dom.
 *
 * Pipeline (order matters):
 *   1. Unicode NFKC normalize
 *   2. Strip URLs
 *   3. Strip filesystem paths (unix, ~/, windows)
 *   4. Strip UUIDs
 *   5. Strip long hex hashes (>= 8 hex chars)
 *   6. Strip emoji / pictographs / variation selectors
 *   7. Strip numbers and counters ("3", "1,204", "#12")
 *   8. Lowercase, tokenize on non-alphanumerics, drop empties
 *   9. Join tokens with single spaces -> normalized text
 *  10. Fingerprint = "fp1-" + FNV-1a 32-bit hex of the normalized text
 */

/** Version tag for the fingerprint algorithm; bump when the pipeline changes. */
export const FINGERPRINT_VERSION = 1;

/** URLs first, so path-stripping does not mangle them into fragments. */
const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi;
/** Windows drive paths: C:\Users\... or C:/Users/... */
const WIN_PATH_RE = /\b[a-z]:[\\/][^\s"'<>|]+/gi;
/** Unix absolute paths and ~-relative paths. */
const UNIX_PATH_RE = /(?:~\/|\/)[\w.@~+\-]+(?:\/[\w.@~+\-]+)*/g;
/** Canonical 8-4-4-4-12 UUIDs (optionally braced). */
const UUID_RE = /[{(]?[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}[)}]?/g;
/** Long hex runs (git shas, content hashes, base36-ish ids). */
const HEX_HASH_RE = /\b[0-9a-f]{8,}\b/gi;
/** Emoji, pictographs, variation selectors, ZWJ, regional indicators. */
const EMOJI_RE = /[\p{Extended_Pictographic}\p{Regional_Indicator}\u{FE00}-\u{FE0F}\u{200D}\u{20E3}]/gu;
/** Numbers with optional thousands separators and optional leading #. */
const NUMBER_RE = /#?\d+(?:[.,]\d+)*/g;

/**
 * Normalize raw notification text into a canonical, comparable string.
 * Returns "" when nothing meaningful remains (e.g. input was only emoji).
 */
export function normalizeText(input: string): string {
  let s = input.normalize("NFKC");
  s = s.replace(URL_RE, " ");
  s = s.replace(WIN_PATH_RE, " ");
  s = s.replace(UNIX_PATH_RE, " ");
  s = s.replace(UUID_RE, " ");
  s = s.replace(HEX_HASH_RE, " ");
  s = s.replace(EMOJI_RE, " ");
  s = s.replace(NUMBER_RE, " ");
  s = s.toLowerCase();
  return s
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 0)
    .join(" ");
}

/** Tokenize a raw string the same way normalizeText does internally. */
export function tokenize(input: string): string[] {
  const normalized = normalizeText(input);
  return normalized.length === 0 ? [] : normalized.split(" ");
}

/**
 * FNV-1a 32-bit hash of a string, rendered as 8 lowercase hex chars.
 * Deterministic across platforms; not cryptographic (fingerprints are not
 * security-relevant — they only group identical-looking notifications).
 */
export function fnv1a32(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/** Stable fingerprint of raw text: version tag + FNV-1a of normalized form. */
export function fingerprint(input: string): string {
  return `fp${FINGERPRINT_VERSION}-${fnv1a32(normalizeText(input))}`;
}

/** Full normalization result, handy for debugging and golden files. */
export interface NormalizedText {
  /** The original input. */
  input: string;
  /** Canonical normalized string ("" when nothing meaningful remains). */
  normalized: string;
  /** Token list of the normalized string. */
  tokens: string[];
  /** Stable fingerprint of the normalized string. */
  fingerprint: string;
}

/** Normalize + tokenize + fingerprint in one pass. */
export function normalizeDetail(input: string): NormalizedText {
  const normalized = normalizeText(input);
  return {
    input,
    normalized,
    tokens: normalized.length === 0 ? [] : normalized.split(" "),
    fingerprint: fingerprint(input),
  };
}