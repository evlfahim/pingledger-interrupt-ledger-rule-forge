/**
 * MV3 background service worker.
 *
 * Wires the three extension ports together:
 *   - ChromeLogStorage  (chrome.storage.local-backed LogStorage)
 *   - JsonlLogStore     (core append-only JSONL log)
 *   - NotificationsCaptureAdapter (chrome.notifications + badge)
 *
 * Every shown notification is captured into the shared ledger schema, so the
 * extension feeds the same log and rule set as the CLI and web app.
 */

import { JsonlLogStore, coreInfo } from "@pingledger/core";
import { realChromeLogStorage } from "./chrome-store.js";
import { realNotificationsAdapter } from "./notifications-adapter.js";

const info = coreInfo();
console.log(`PingLedger ext loaded: ${info.name} v${info.version}`);

const storage = realChromeLogStorage();
const clock = { now: () => Date.now() };
const store = new JsonlLogStore(storage, clock);
const adapter = realNotificationsAdapter();

async function main(): Promise<void> {
  // Hydrate the in-memory log from chrome.storage.local first.
  await storage.load();
  adapter.start((event) => {
    try {
      store.append(event);
    } catch (err) {
      console.warn("PingLedger: failed to append event", err);
    }
  });
  console.log(`PingLedger ext capturing; ${store.count()} events in ledger`);
}

void main();