/**
 * chrome.storage-backed LogStorage.
 *
 * The core's JsonlLogStore expects a synchronous LogStorage port (read/append).
 * chrome.storage.local is asynchronous, so this adapter keeps the log text in
 * memory and mirrors every append into chrome.storage.local (fire-and-forget
 * write-through). On startup the host calls `load()` to hydrate memory from
 * storage; after that, reads are synchronous and appends never block capture.
 *
 * The storage port is injected so tests can pass a fake; nothing here imports
 * the real `chrome` global directly except the default port factory.
 */

import type { LogStorage } from "@pingledger/core";

/** The subset of chrome.storage.local we use, injected as a port. */
export interface ChromeStoragePort {
  get(key: string, callback: (values: Record<string, unknown>) => void): void;
  set(items: Record<string, unknown>, callback?: () => void): void;
}

/** Storage key under which the JSONL log text is kept. */
export const LOG_STORAGE_KEY = "ledgerLog";

export class ChromeLogStorage implements LogStorage {
  private text = "";
  private readonly port: ChromeStoragePort;
  private readonly key: string;

  constructor(port: ChromeStoragePort, key = LOG_STORAGE_KEY) {
    this.port = port;
    this.key = key;
  }

  /** Hydrate the in-memory log from chrome.storage.local. */
  load(): Promise<void> {
    return new Promise((resolve) => {
      this.port.get(this.key, (values) => {
        const stored = values[this.key];
        this.text = typeof stored === "string" ? stored : "";
        resolve();
      });
    });
  }

  read(): string {
    return this.text;
  }

  append(text: string): void {
    this.text += text;
    // Write-through mirror; failures must never break capture.
    this.port.set({ [this.key]: this.text });
  }

  /** Current log text as it would be persisted (same as read()). */
  snapshot(): string {
    return this.text;
  }
}

/** Build a ChromeLogStorage bound to the real chrome.storage.local. */
export function realChromeLogStorage(): ChromeLogStorage {
  return new ChromeLogStorage(chrome.storage.local);
}