/**
 * PingLedger web UI — zero-framework vanilla TS single page.
 * Timeline, cluster cards, backtest preview and digest view arrive in step 11.
 */
import { coreInfo } from "@pingledger/core";

const root = document.getElementById("app");
if (root) {
  const info = coreInfo();
  const h = document.createElement("h1");
  h.textContent = "PingLedger";
  const p = document.createElement("p");
  p.textContent = `${info.name} v${info.version} scaffolded — UI arrives in step 11.`;
  root.replaceChildren(h, p);
}