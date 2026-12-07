/**
 * PingLedger local HTTP server — the same-origin API that wires the web UI to
 * the core.
 *
 * The server is a thin shell around a pure `LedgerService` (all logic, no
 * node:* imports) plus a tiny node:http transport. It serves:
 *
 *   GET  /            → index.html
 *   GET  /web.js      → the bundled UI (from dist/)
 *   GET  /events      → InterruptEvent[] (log order)
 *   GET  /decisions   → Decision[] (current decisions, one per decided event)
 *   GET  /rules       → RuleFile
 *   GET  /clusters    → ClusterResult
 *   GET  /digest      → { items, markdown, csv }
 *   POST /events      → record one interrupt (body: NewInterruptEvent)
 *   POST /propose     → forge a candidate rule from a cluster (body:
 *                       { clusterKey, action, name? }) → { rule, report }
 *   POST /backtest    → backtest a candidate rule (body: { rule }) → report
 *   POST /apply       → apply a candidate rule (body: { rule, force? }) →
 *                       { applied, reason?, recorded }
 *   POST /undo        → undo a decision (body: { decisionId }) → { ok }
 *   POST /digest      → export a digest (body: { format?: "md"|"csv" }) →
 *                       { items, markdown, csv, path? }
 *
 * Everything is written to a single portable `./data` folder (same layout as
 * the CLI), so the server and the CLI can share one ledger.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdirSync, readFileSync, writeFileSync, appendFileSync, existsSync } from "node:fs";
import { join, extname, normalize } from "node:path";
import { createHash } from "node:crypto";
import {
  JsonlLogStore,
  DecisionLogStore,
  clusterEvents,
  decideInterrupt,
  backtestRule,
  parseRuleFile,
  serializeRuleFile,
  makeRule,
  validateRule,
  RULE_SCHEMA_VERSION,
  type Clock,
  type LogStorage,
  type Rule,
  type RuleFile,
  type RuleActionType,
  type InterruptEvent,
  type Decision,
  type BacktestReport,
} from "@pingledger/core";

// ---------------------------------------------------------------------------
// LedgerService — pure logic, no node:* imports.
// ---------------------------------------------------------------------------

/** The valid rule-forge actions, mirroring the core's RuleActionType. */
const FORGE_ACTIONS: readonly RuleActionType[] = ["mute", "defer", "batch", "badge-only", "allow"];

/**
 * The ledger behind the HTTP API.
 *
 * All state lives behind the injected `events` / `decisions` log stores and
 * the injected `rules` accessor/mutator, so tests can wire in-memory stores
 * while the real server wires fs-backed ones.
 */
export class LedgerService {
  private readonly events: JsonlLogStore;
  private readonly decisions: DecisionLogStore;
  private readonly clock: Clock;
  private readonly loadRules: () => RuleFile;
  private readonly saveRules: (file: RuleFile) => void;

  constructor(deps: {
    events: JsonlLogStore;
    decisions: DecisionLogStore;
    clock: Clock;
    loadRules: () => RuleFile;
    saveRules: (file: RuleFile) => void;
  }) {
    this.events = deps.events;
    this.decisions = deps.decisions;
    this.clock = deps.clock;
    this.loadRules = deps.loadRules;
    this.saveRules = deps.saveRules;
  }

  /** Burst sizes derived exactly like the backtester, so decisions match. */
  private burstSizes(): Map<string, number> {
    const { events } = this.events.replay();
    const sizes = new Map<string, number>();
    for (const cluster of clusterEvents(events).clusters) {
      for (const burst of cluster.bursts) {
        for (const id of burst.eventIds) {
          sizes.set(id, burst.count);
        }
      }
    }
    return sizes;
  }

  /** GET /events — all interrupt events in log order. */
  listEvents(): InterruptEvent[] {
    return this.events.replay().events;
  }

  /** POST /events — record one interrupt; returns the stamped event. */
  recordEvent(input: unknown): InterruptEvent {
    const v = input as Record<string, unknown>;
    return this.events.append({
      app: String(v["app"] ?? ""),
      sender: String(v["sender"] ?? ""),
      title: String(v["title"] ?? ""),
      bodyHash: typeof v["bodyHash"] === "string" ? v["bodyHash"] : sha256(String(v["body"] ?? "")),
      task: typeof v["task"] === "string" && v["task"] !== "" ? v["task"] : null,
      source: typeof v["source"] === "string" && v["source"] !== "" ? v["source"] : "web",
    });
  }

  /** GET /decisions — current decisions (one per decided event). */
  listDecisions() {
    return [...this.decisions.replay().current.values()];
  }

  /** GET /rules — the current rule file. */
  getRules(): RuleFile {
    return this.loadRules();
  }

  /** GET /clusters — clusters + burst stats over the whole log. */
  getClusters() {
    return clusterEvents(this.events.replay().events);
  }

  /**
   * POST /propose — forge a candidate rule from a cluster card and backtest it
   * against history. The candidate is NOT persisted; the UI applies it via
   * POST /apply once the backtest looks safe.
   */
  propose(input: unknown): { rule: Rule; report: BacktestReport } {
    const v = input as Record<string, unknown>;
    const clusterKey = v["clusterKey"];
    const action = v["action"];
    if (typeof clusterKey !== "string" || clusterKey === "") {
      throw new Error("clusterKey must be a non-empty string");
    }
    if (typeof action !== "string" || !FORGE_ACTIONS.includes(action as RuleActionType)) {
      throw new Error(`action must be one of ${FORGE_ACTIONS.join(", ")}`);
    }
    const { clusters } = this.getClusters();
    const cluster = clusters.find((c) => c.key === clusterKey);
    if (cluster === undefined) {
      throw new Error(`no cluster with key "${clusterKey}"`);
    }
    const file = this.loadRules();
    const rule = makeRule({
      id: nextRuleId(file.rules),
      name:
        typeof v["name"] === "string" && v["name"] !== ""
          ? v["name"]
          : `${action} ${cluster.app} / ${cluster.sender}`,
      match: { app: cluster.app, sender: cluster.sender, fingerprint: cluster.fingerprint },
      action: { type: action as RuleActionType },
      priority: 10,
      createdAt: this.clock.now(),
    });
    const report = backtestRule(rule, this.events.replay().events, { now: this.clock.now() });
    return { rule, report };
  }

  /** POST /backtest — backtest a candidate rule against history. */
  backtest(input: unknown) {
    const v = input as Record<string, unknown>;
    const rule = validateRule(v["rule"]);
    return backtestRule(rule, this.events.replay().events, { now: this.clock.now() });
  }

  /**
   * POST /apply — apply a candidate rule: persist it, then record one decision
   * per suppressed event under the full rule set. High-risk rules are refused
   * unless `force` is true.
   */
  apply(input: unknown): { applied: boolean; reason?: string; recorded: number } {
    const v = input as Record<string, unknown>;
    const rule = validateRule(v["rule"]);
    const force = v["force"] === true;
    const events = this.events.replay().events;
    const report = backtestRule(rule, events, { now: this.clock.now() });
    if (report.needsReview && !force) {
      return {
        applied: false,
        reason:
          `risk ${report.riskScore.toFixed(2)} ≥ threshold ${report.reviewThreshold.toFixed(2)} — ` +
          `confirm with force to apply anyway`,
        recorded: 0,
      };
    }

    const file = this.loadRules();
    if (!file.rules.some((r) => r.id === rule.id)) {
      file.rules.push(rule);
      this.saveRules(file);
    }

    // Record decisions for every suppressed event under the applied rule set.
    const sizes = this.burstSizes();
    const now = this.clock.now();
    let recorded = 0;
    for (const ev of events) {
      const draft = decideInterrupt(ev, file.rules, { now, burstSize: sizes.get(ev.id) ?? 1 });
      if (draft.action !== "allow") {
        this.decisions.record(draft);
        recorded += 1;
      }
    }
    return { applied: true, recorded };
  }

  /** POST /undo — undo a decision by id (append-only; restores the prior one). */
  undo(input: unknown): { ok: true; entryId: string } {
    const v = input as Record<string, unknown>;
    const decisionId = v["decisionId"];
    if (typeof decisionId !== "string" || decisionId === "") {
      throw new Error("decisionId must be a non-empty string");
    }
    const entry = this.decisions.undo(decisionId);
    return { ok: true, entryId: entry.id };
  }

  /**
   * GET/POST /digest — deferred items grouped by cluster, rendered as Markdown
   * and CSV. When `persist` is true the Markdown digest is also written to the
   * data folder (same naming as the CLI).
   */
  digest(opts: { format?: string; persist?: boolean; dataDir?: string } = {}): {
    items: { event: InterruptEvent; decision: Decision }[];
    markdown: string;
    csv: string;
    path?: string;
  } {
    const format = opts.format ?? "md";
    if (format !== "md" && format !== "csv") {
      throw new Error(`format must be "md" or "csv"`);
    }
    const { events } = this.events.replay();
    const current = this.decisions.replay().current;
    const items: { event: InterruptEvent; decision: Decision }[] = [];
    for (const ev of events) {
      const decision = current.get(ev.id);
      if (decision !== undefined && decision.action === "defer") {
        items.push({ event: ev, decision });
      }
    }

    // Markdown: group deferred items by cluster.
    const { clusters } = clusterEvents(items.map((i) => i.event));
    const md: string[] = ["# PingLedger digest", "", `Generated ${fmtTs(this.clock.now())}`, ""];
    if (clusters.length === 0) {
      md.push("_Nothing was deferred — the digest is empty._");
    }
    for (const c of clusters) {
      md.push(`## ${c.app} / ${c.sender} — ${c.count} deferred`);
      md.push("");
      for (const id of c.eventIds) {
        const ev = items.find((i) => i.event.id === id)?.event;
        if (ev !== undefined) {
          md.push(
            `- ${fmtTs(ev.ts)} — "${ev.title}"${ev.task === null ? "" : ` (task: ${ev.task})`}`,
          );
        }
      }
      md.push("");
    }
    const markdown = md.join("\n") + "\n";

    // CSV: flat table of deferred items.
    const csvLines = ["ts,id,app,sender,title,task"];
    for (const { event } of items) {
      csvLines.push(
        [
          fmtTs(event.ts),
          event.id,
          csvEscape(event.app),
          csvEscape(event.sender),
          csvEscape(event.title),
          csvEscape(event.task ?? ""),
        ].join(","),
      );
    }
    const csv = csvLines.join("\n") + "\n";

    let path: string | undefined;
    if (opts.persist === true && opts.dataDir !== undefined) {
      mkdirSync(opts.dataDir, { recursive: true });
      path = join(opts.dataDir, `digest-${this.clock.now()}.${format}`);
      writeFileSync(path, format === "csv" ? csv : markdown);
    }
    return { items, markdown, csv, ...(path === undefined ? {} : { path }) };
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function fmtTs(ts: number): string {
  return new Date(ts).toISOString();
}

function csvEscape(s: string): string {
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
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

function emptyRuleFile(): RuleFile {
  return { schema: RULE_SCHEMA_VERSION, rules: [] };
}

// ---------------------------------------------------------------------------
// HTTP transport
// ---------------------------------------------------------------------------

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

/** Read and parse a JSON request body; throws on malformed JSON. */
async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  if (text.trim() === "") return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("request body is not valid JSON");
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(text);
}

function sendError(res: ServerResponse, status: number, message: string): void {
  sendJson(res, status, { error: message });
}

/**
 * Route one request. Returns true when the route was handled.
 *
 * Exported separately from `startServer` so tests can drive the routing
 * without binding a port.
 */
export async function route(
  service: LedgerService,
  method: string,
  path: string,
  body: unknown,
): Promise<{ status: number; body: unknown }> {
  const pathname = path.split("?")[0] ?? "/";
  try {
    if (method === "GET") {
      switch (pathname) {
        case "/events":
          return { status: 200, body: service.listEvents() };
        case "/decisions":
          return { status: 200, body: service.listDecisions() };
        case "/rules":
          return { status: 200, body: service.getRules() };
        case "/clusters":
          return { status: 200, body: service.getClusters() };
        case "/digest":
          return { status: 200, body: service.digest() };
        default:
          return { status: 404, body: { error: `no route: GET ${pathname}` } };
      }
    }
    if (method === "POST") {
      switch (pathname) {
        case "/events":
          return { status: 201, body: service.recordEvent(body) };
        case "/propose":
          return { status: 200, body: service.propose(body) };
        case "/backtest":
          return { status: 200, body: service.backtest(body) };
        case "/apply":
          return { status: 200, body: service.apply(body) };
        case "/undo":
          return { status: 200, body: service.undo(body) };
        case "/digest": {
          const v = (body ?? {}) as Record<string, unknown>;
          return {
            status: 200,
            body: service.digest({
              format: typeof v["format"] === "string" ? v["format"] : "md",
            }),
          };
        }
        default:
          return { status: 404, body: { error: `no route: POST ${pathname}` } };
      }
    }
    return { status: 405, body: { error: `method ${method} not allowed` } };
  } catch (err) {
    return { status: 400, body: { error: err instanceof Error ? err.message : String(err) } };
  }
}

/** Options for `startServer`. */
export interface ServerOptions {
  /** Port to bind; 0 picks a free one. Defaults to 4310. */
  port?: number;
  /** Host to bind. Defaults to 127.0.0.1 (local-only, same-origin). */
  host?: string;
  /** The ledger service to route against. */
  service: LedgerService;
  /** Directory to serve static files from (index.html, web.js). */
  staticDir?: string;
}

/** The running server: bound address plus a clean shutdown. */
export interface RunningServer {
  /** The actual bound port (useful when port was 0). */
  port: number;
  /** Base URL, e.g. `http://127.0.0.1:4310`. */
  url: string;
  /** Stop the server and wait for it to close. */
  close(): Promise<void>;
}

/**
 * Start the local HTTP server: JSON API routes plus static file serving for
 * the UI (index.html at `/`, everything else under `staticDir`).
 */
export function startServer(opts: ServerOptions): Promise<RunningServer> {
  const staticDir = opts.staticDir;
  const server: Server = createServer((req, res) => {
    void (async () => {
      const method = req.method ?? "GET";
      const url = req.url ?? "/";
      const pathname = url.split("?")[0] ?? "/";

      // JSON API routes.
      if (
        ["/events", "/decisions", "/rules", "/clusters", "/digest", "/propose", "/backtest", "/apply", "/undo"].includes(
          pathname,
        )
      ) {
        let body: unknown = {};
        if (method === "POST") {
          try {
            body = await readJsonBody(req);
          } catch (err) {
            sendError(res, 400, err instanceof Error ? err.message : String(err));
            return;
          }
        }
        const result = await route(opts.service, method, url, body);
        sendJson(res, result.status, result.body);
        return;
      }

      // Static files (UI).
      if (method === "GET" && staticDir !== undefined) {
        const rel = pathname === "/" ? "index.html" : normalize(pathname).replace(/^(\.\.[/\\])+/, "");
        const file = join(staticDir, rel);
        if (existsSync(file)) {
          const ext = extname(file);
          res.writeHead(200, { "content-type": CONTENT_TYPES[ext] ?? "application/octet-stream" });
          res.end(readFileSync(file));
          return;
        }
      }
      sendError(res, 404, `not found: ${method} ${pathname}`);
    })();
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 4310, opts.host ?? "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : (opts.port ?? 4310);
      resolve({
        port,
        url: `http://${opts.host ?? "127.0.0.1"}:${String(port)}`,
        close: () =>
          new Promise<void>((res, rej) => {
            server.close((err) => (err ? rej(err) : res()));
          }),
      });
    });
  });
}

// ---------------------------------------------------------------------------
// Real host wiring: ./data folder, real clock, fs-backed stores.
// ---------------------------------------------------------------------------

/** Build a LedgerService backed by a real `./data` folder. */
export function createDataService(dataDir: string, clock: Clock = { now: () => Date.now() }): LedgerService {
  const eventsPath = join(dataDir, "events.jsonl");
  const decisionsPath = join(dataDir, "decisions.jsonl");
  const rulesPath = join(dataDir, "rules.json");

  const eventStorage: LogStorage = {
    read(): string {
      return existsSync(eventsPath) ? readFileSync(eventsPath, "utf8") : "";
    },
    append(text: string): void {
      mkdirSync(dataDir, { recursive: true });
      appendFileSync(eventsPath, text);
    },
  };
  const decisionStorage: LogStorage = {
    read(): string {
      return existsSync(decisionsPath) ? readFileSync(decisionsPath, "utf8") : "";
    },
    append(text: string): void {
      mkdirSync(dataDir, { recursive: true });
      appendFileSync(decisionsPath, text);
    },
  };

  return new LedgerService({
    events: new JsonlLogStore(eventStorage, clock),
    decisions: new DecisionLogStore(decisionStorage, clock),
    clock,
    loadRules(): RuleFile {
      if (!existsSync(rulesPath)) return emptyRuleFile();
      return parseRuleFile(readFileSync(rulesPath, "utf8"));
    },
    saveRules(file: RuleFile): void {
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(rulesPath, serializeRuleFile(file) + "\n");
    },
  });
}

// ---------------------------------------------------------------------------
// Entry point: `node apps/web/src/server.ts` serves ./data + dist on :4310.
// ---------------------------------------------------------------------------

const isMain =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  process.argv[1] !== undefined &&
  import.meta.url === new URL(`file://${process.argv[1]}`).href;

if (isMain) {
  const dataDir = join(process.cwd(), "data");
  const staticDir = join(process.cwd(), "dist");
  const service = createDataService(dataDir);
  void startServer({ service, staticDir, port: 4310 }).then((s) => {
    console.log(`PingLedger web server on ${s.url} (data: ${dataDir})`);
  });
}