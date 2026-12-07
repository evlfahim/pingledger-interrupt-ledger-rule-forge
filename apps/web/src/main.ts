/**
 * PingLedger web UI — zero-framework vanilla TS single page.
 *
 * Views:
 *   - Timeline: every interrupt event, newest first, with its current decision.
 *   - Cluster cards: one-click mute / defer / batch buttons that forge a rule
 *     and show a backtest preview before it is applied.
 *   - Backtest preview panel: suppressed count, distinct senders, risk score
 *     with the review threshold, and per-event risk breakdown.
 *   - Digest view: deferred items grouped by cluster.
 *
 * Data access goes through the `LedgerApi` port (fetch-backed by default,
 * in-memory for tests). The UI never touches storage directly.
 */
import {
  clusterEvents,
  backtestRule,
  makeRule,
  type Cluster,
  type InterruptEvent,
  type Rule,
  type RuleActionType,
  type BacktestReport,
  type Decision,
} from "@pingledger/core";

// ---------------------------------------------------------------------------
// API port
// ---------------------------------------------------------------------------

/** A digest item: a deferred interrupt plus its decision. */
export interface DigestItem {
  event: InterruptEvent;
  decision: Decision;
}

/** The data port the UI renders against. */
export interface LedgerApi {
  /** All interrupt events, in log order. */
  events(): Promise<InterruptEvent[]>;
  /** Current decisions per event id. */
  decisions(): Promise<Map<string, Decision>>;
  /** All rules currently in the rule file. */
  rules(): Promise<Rule[]>;
  /** Forge a candidate rule from a cluster + action (not yet applied). */
  propose(clusterKey: string, action: RuleActionType): Promise<{ rule: Rule; report: BacktestReport }>;
  /** Apply a candidate rule and record decisions for suppressed events. */
  apply(rule: Rule, force: boolean): Promise<{ applied: boolean; reason?: string }>;
  /** Undo a decision by id. */
  undo(decisionId: string): Promise<void>;
}

/** Fetch-backed LedgerApi talking to the local HTTP server (step 12 wires it). */
export class HttpLedgerApi implements LedgerApi {
  private readonly base: string;

  constructor(base = "") {
    this.base = base;
  }

  private async get<T>(path: string): Promise<T> {
    const res = await fetch(`${this.base}${path}`);
    if (!res.ok) throw new Error(`${path} → HTTP ${res.status}`);
    return (await res.json()) as T;
  }

  private async post<T>(path: string, body: unknown): Promise<T> {
    const res = await fetch(`${this.base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${path} → HTTP ${res.status}`);
    return (await res.json()) as T;
  }

  async events(): Promise<InterruptEvent[]> {
    return this.get<InterruptEvent[]>("/events");
  }

  async decisions(): Promise<Map<string, Decision>> {
    const list = await this.get<Decision[]>("/decisions");
    return new Map(list.map((d) => [d.eventId, d]));
  }

  async rules(): Promise<Rule[]> {
    const file = await this.get<{ rules: Rule[] }>("/rules");
    return file.rules;
  }

  async propose(clusterKey: string, action: RuleActionType): Promise<{ rule: Rule; report: BacktestReport }> {
    return this.post("/propose", { clusterKey, action });
  }

  async apply(rule: Rule, force: boolean): Promise<{ applied: boolean; reason?: string }> {
    return this.post("/apply", { rule, force });
  }

  async undo(decisionId: string): Promise<void> {
    await this.post("/undo", { decisionId });
  }
}

// ---------------------------------------------------------------------------
// In-memory API (demo data + tests)
// ---------------------------------------------------------------------------

/** Deterministic demo events so the UI is useful before the API exists. */
function demoEvents(): InterruptEvent[] {
  const day = 24 * 60 * 60 * 1000;
  const base = Date.UTC(2026, 11, 7, 8, 0, 0);
  const mk = (
    i: number,
    app: string,
    sender: string,
    title: string,
    ts: number,
    task: string | null,
  ): InterruptEvent => ({
    id: `e${i}`,
    schema: 1,
    ts,
    app,
    sender,
    title,
    bodyHash: "",
    task,
    source: "demo",
  });
  const out: InterruptEvent[] = [];
  let i = 1;
  // Slack #general mention storms at 9 and 14.
  for (let k = 0; k < 6; k++) {
    out.push(mk(i++, "Slack", "#general", `${k + 1} new mentions`, base + 1 * 60 * 60 * 1000 + k * 30 * 1000, null));
  }
  for (let k = 0; k < 4; k++) {
    out.push(mk(i++, "Slack", "#general", `${k + 1} new mentions`, base + 6 * 60 * 60 * 1000 + k * 30 * 1000, "write Q3 report"));
  }
  // Mail newsletters.
  for (let k = 0; k < 5; k++) {
    out.push(mk(i++, "Mail", "newsletter@example.com", `Weekly digest #${100 + k}`, base + 2 * 60 * 60 * 1000 + k * 10 * 60 * 1000, null));
  }
  // Calendar + one urgent one-off.
  out.push(mk(i++, "Calendar", "team-calendar", "Meeting in 15 minutes", base + 3 * 60 * 60 * 1000, null));
  out.push(mk(i++, "PagerDuty", "oncall", "URGENT: production incident", base + 4 * 60 * 60 * 1000, null));
  out.push(mk(i++, "Slack", "boss", "Do you have a minute?", base + 5 * 60 * 60 * 1000, "write Q3 report"));
  return out;
}

/** In-memory LedgerApi with demo data; mutations stay in memory. */
export class MemoryLedgerApi implements LedgerApi {
  private eventsList: InterruptEvent[];
  private rulesList: Rule[] = [];
  private decisionMap = new Map<string, Decision>();
  private nextDecision = 1;
  private nextRule = 1;

  constructor(events?: InterruptEvent[]) {
    this.eventsList = events ?? demoEvents();
  }

  async events(): Promise<InterruptEvent[]> {
    return [...this.eventsList];
  }

  async decisions(): Promise<Map<string, Decision>> {
    return new Map(this.decisionMap);
  }

  async rules(): Promise<Rule[]> {
    return [...this.rulesList];
  }

  async propose(clusterKey: string, action: RuleActionType): Promise<{ rule: Rule; report: BacktestReport }> {
    const { clusters } = clusterEvents(this.eventsList);
    const cluster = clusters.find((c) => c.key === clusterKey);
    if (cluster === undefined) throw new Error(`no cluster with key "${clusterKey}"`);
    const rule = makeRule({
      id: `rule-${String(this.nextRule++).padStart(4, "0")}`,
      name: `${action} ${cluster.app} / ${cluster.sender}`,
      match: { app: cluster.app, sender: cluster.sender, fingerprint: cluster.fingerprint },
      action: { type: action },
      priority: 10,
      createdAt: Date.now(),
    });
    const report = backtestRule(rule, this.eventsList, { now: Date.now() });
    return { rule, report };
  }

  async apply(rule: Rule, force: boolean): Promise<{ applied: boolean; reason?: string }> {
    const report = backtestRule(rule, this.eventsList, { now: Date.now() });
    if (report.needsReview && !force) {
      return { applied: false, reason: `risk ${report.riskScore.toFixed(2)} ≥ threshold ${report.reviewThreshold.toFixed(2)} — confirm to apply anyway` };
    }
    this.rulesList.push(rule);
    for (const m of report.matches) {
      if (!m.suppressed) continue;
      const decision: Decision = {
        id: `d${this.nextDecision++}`,
        ts: Date.now(),
        eventId: m.eventId,
        action: rule.action.type,
        reason: `rule "${rule.name}" (${rule.id}) matched — ${rule.action.type}`,
        ruleId: rule.id,
      };
      this.decisionMap.set(decision.eventId, decision);
    }
    return { applied: true };
  }

  async undo(decisionId: string): Promise<void> {
    for (const [eventId, d] of this.decisionMap) {
      if (d.id === decisionId) {
        this.decisionMap.delete(eventId);
        return;
      }
    }
    throw new Error(`no decision with id "${decisionId}"`);
  }
}

// ---------------------------------------------------------------------------
// DOM helpers
// ---------------------------------------------------------------------------

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Record<string, string>,
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (attrs !== undefined) {
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "class") node.className = v;
      else node.setAttribute(k, v);
    }
  }
  for (const c of children) {
    node.append(typeof c === "string" ? document.createTextNode(c) : c);
  }
  return node;
}

function fmtTime(ts: number): string {
  return new Date(ts).toLocaleString();
}

function fmtHour(h: number): string {
  return h === 0 ? "all-day" : `${String(h).padStart(2, "0")}:00`;
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

export type ViewName = "timeline" | "clusters" | "digest";

/** Application state shared across views. */
export interface AppState {
  api: LedgerApi;
  events: InterruptEvent[];
  decisions: Map<string, Decision>;
  rules: Rule[];
  view: ViewName;
  /** Cluster key currently shown in the backtest preview panel. */
  preview: { rule: Rule; report: BacktestReport } | null;
  /** Status line shown under the nav. */
  status: string;
}

/** Render the timeline view: every event with its current decision. */
export function renderTimeline(state: AppState, root: HTMLElement): void {
  const decisions = state.decisions;
  const rows = [...state.events].reverse().map((ev) => {
    const d = decisions.get(ev.id);
    const action = d?.action ?? "allow";
    return el(
      "li",
      { class: `event action-${action}` },
      el("span", { class: "ts" }, fmtTime(ev.ts)),
      el("span", { class: "app" }, ev.app),
      el("span", { class: "sender" }, ev.sender),
      el("span", { class: "title" }, ev.title),
      ev.task === null ? el("span", { class: "task" }, "") : el("span", { class: "task" }, `task: ${ev.task}`),
      el("span", { class: "decision" }, d === undefined ? "allowed" : `${d.action} (${d.id})`),
    );
  });
  const list = el("ul", { class: "timeline" }, ...rows);
  root.replaceChildren(
    el("h2", {}, `Timeline — ${state.events.length} interrupts`),
    state.events.length === 0 ? el("p", { class: "empty" }, "No interrupts recorded yet.") : list,
  );
}

/** Render one cluster card with one-click rule-forge buttons. */
function renderClusterCard(
  cluster: Cluster,
  state: AppState,
  onPreview: (p: { rule: Rule; report: BacktestReport }) => void,
  onStatus: (msg: string) => void,
): HTMLElement {
  const actions: RuleActionType[] = ["mute", "defer", "batch"];
  const buttons = actions.map((action) =>
    el(
      "button",
      { class: `forge forge-${action}`, "data-cluster": cluster.key, "data-action": action },
      `${action} this`,
    ),
  );
  const card = el(
    "div",
    { class: "cluster-card", "data-key": cluster.key },
    el("h3", {}, `${cluster.app} / ${cluster.sender}`),
    el("p", { class: "meta" }, `${cluster.count} interrupts · ${cluster.bursts.length} bursts · ${fmtHour(cluster.hourBucket)}`),
    el("p", { class: "latest" }, `latest: "${cluster.latestTitle}"`),
    el("div", { class: "actions" }, ...buttons),
  );

  actions.forEach((action, idx) => {
    const btn = buttons[idx];
    if (btn === undefined) return;
    btn.addEventListener("click", async () => {
      try {
        const p = await state.api.propose(cluster.key, action);
        onPreview(p);
        onStatus(`proposed ${p.rule.id} → ${action}: ${p.report.suppressedCount} suppressed, risk ${p.report.riskScore.toFixed(2)}`);
      } catch (err) {
        onStatus(`propose failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
  });
  return card;
}

/** Render the backtest preview panel for a candidate rule. */
export function renderBacktestPanel(state: AppState, root: HTMLElement): void {
  const p = state.preview;
  if (p === null) {
    root.replaceChildren(el("p", { class: "empty" }, "No rule preview yet — click mute/defer/batch on a cluster card."));
    return;
  }
  const { rule, report } = p;
  const applyBtn = el("button", { class: "apply" }, "Apply rule");
  const forceBtn = el("button", { class: "apply-force" }, "Apply anyway (force)");
  applyBtn.addEventListener("click", () => void applyCandidate(state, rule, false));
  forceBtn.addEventListener("click", () => void applyCandidate(state, rule, true));

  const factorRows = Object.entries(report.riskFactorCounts).map(
    ([factor, count]) => el("li", {}, `${factor}: ${String(count)}`),
  );

  root.replaceChildren(
    el(
      "div",
      { class: `backtest-panel ${report.needsReview ? "needs-review" : ""}` },
      el("h3", {}, `Preview: ${rule.name}`),
      el("p", {}, `action: ${rule.action.type} · priority ${String(rule.priority)}`),
      el(
        "p",
        { class: "stats" },
        `${String(report.matchedCount)} matched · ${String(report.suppressedCount)} suppressed · ` +
          `${String(report.distinctSenders)} distinct sender(s)`,
      ),
      el(
        "p",
        { class: `risk ${report.needsReview ? "risk-high" : "risk-ok"}` },
        `risk score ${report.riskScore.toFixed(2)} (threshold ${report.reviewThreshold.toFixed(2)})` +
          (report.needsReview ? " — ⚠ needs review" : ""),
      ),
      el("ul", { class: "risk-factors" }, ...factorRows),
      el("div", { class: "actions" }, applyBtn, forceBtn),
    ),
  );
}

async function applyCandidate(state: AppState, rule: Rule, force: boolean): Promise<void> {
  try {
    const result = await state.api.apply(rule, force);
    if (result.applied) {
      state.preview = null;
      await refresh(state);
      render(state);
      setStatus(state, `applied ${rule.id} (${rule.action.type})`);
    } else {
      setStatus(state, `blocked: ${result.reason ?? "needs review"}`);
    }
  } catch (err) {
    setStatus(state, `apply failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Render the clusters view: cards + backtest preview panel. */
export function renderClusters(state: AppState, root: HTMLElement): void {
  const { clusters } = clusterEvents(state.events);
  const previewRoot = el("section", { class: "preview" });
  const cards = clusters.map((c) =>
    renderClusterCard(c, state, (p) => {
      state.preview = p;
      renderBacktestPanel(state, previewRoot);
    }, (msg) => setStatus(state, msg)),
  );
  root.replaceChildren(
    el("h2", {}, `Clusters — ${String(clusters.length)} cards from ${String(state.events.length)} events`),
    clusters.length === 0 ? el("p", { class: "empty" }, "No clusters yet.") : el("div", { class: "cards" }, ...cards),
    previewRoot,
  );
  renderBacktestPanel(state, previewRoot);
}

/** Render the digest view: deferred items grouped by cluster. */
export function renderDigest(state: AppState, root: HTMLElement): void {
  const deferred = state.events.filter((ev) => state.decisions.get(ev.id)?.action === "defer");
  if (deferred.length === 0) {
    root.replaceChildren(
      el("h2", {}, "Digest"),
      el("p", { class: "empty" }, "Nothing was deferred — the digest is empty."),
    );
    return;
  }
  const { clusters } = clusterEvents(deferred);
  const byId = new Map(state.events.map((ev) => [ev.id, ev]));
  const sections = clusters.map((c) => {
    const items = c.eventIds
      .map((id) => byId.get(id))
      .filter((ev): ev is InterruptEvent => ev !== undefined)
      .map((ev) =>
        el(
          "li",
          {},
          `${fmtTime(ev.ts)} — "${ev.title}"${ev.task === null ? "" : ` (task: ${ev.task})`}`,
        ),
      );
    return el("section", { class: "digest-cluster" }, el("h3", {}, `${c.app} / ${c.sender} — ${String(c.count)} deferred`), el("ul", {}, ...items));
  });
  root.replaceChildren(el("h2", {}, `Digest — ${String(deferred.length)} deferred items`), ...sections);
}

// ---------------------------------------------------------------------------
// App shell
// ---------------------------------------------------------------------------

function setStatus(state: AppState, msg: string): void {
  state.status = msg;
  const node = document.getElementById("status");
  if (node !== null) node.textContent = msg;
}

/** Reload events/decisions/rules from the API into the state. */
export async function refresh(state: AppState): Promise<void> {
  state.events = await state.api.events();
  state.decisions = await state.api.decisions();
  state.rules = await state.api.rules();
}

/** Render the whole app for the current state. */
export function render(state: AppState): void {
  const root = document.getElementById("app");
  if (root === null) return;

  const navButtons: { name: ViewName; label: string }[] = [
    { name: "timeline", label: "Timeline" },
    { name: "clusters", label: "Clusters" },
    { name: "digest", label: "Digest" },
  ];
  const nav = el(
    "nav",
    {},
    ...navButtons.map(({ name, label }) =>
      el(
        "button",
        { class: `nav-btn ${state.view === name ? "active" : ""}`, "data-view": name },
        label,
      ),
    ),
  );
  for (const btn of nav.querySelectorAll<HTMLButtonElement>(".nav-btn")) {
    btn.addEventListener("click", () => {
      const view = btn.dataset.view as ViewName | undefined;
      if (view !== undefined) {
        state.view = view;
        render(state);
      }
    });
  }

  const main = el("main", {});
  if (state.view === "timeline") renderTimeline(state, main);
  else if (state.view === "clusters") renderClusters(state, main);
  else renderDigest(state, main);

  root.replaceChildren(
    el("h1", {}, "PingLedger"),
    nav,
    el("p", { id: "status" }, state.status),
    main,
  );
}

/** Boot the app with the given API (defaults to the HTTP API). */
export async function boot(api?: LedgerApi): Promise<void> {
  const state: AppState = {
    api: api ?? new HttpLedgerApi(),
    events: [],
    decisions: new Map(),
    rules: [],
    view: "timeline",
    preview: null,
    status: "",
  };
  try {
    await refresh(state);
  } catch (err) {
    state.status = `could not load ledger: ${err instanceof Error ? err.message : String(err)}`;
  }
  render(state);
}

if (typeof document !== "undefined" && document.getElementById("app") !== null) {
  void boot();
}