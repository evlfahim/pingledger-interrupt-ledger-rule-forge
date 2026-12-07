/**
 * Minimal MV3 chrome typings — just enough for the PingLedger adapter.
 *
 * We deliberately avoid @types/chrome: the extension only touches a handful
 * of APIs (notifications, storage.local, action badge, runtime), and the
 * adapters receive them through injected ports so they stay testable with
 * fakes. Keep this file in sync with the ports in chrome-store.ts and
 * notifications-adapter.ts.
 */

interface ChromeNotification {
  id: string;
  appId?: string;
  title?: string;
  message?: string;
}

interface ChromeNotificationsApi {
  get(
    notificationId: string,
    callback: (notification: ChromeNotification | undefined) => void,
  ): void;
  clear(notificationId: string, callback?: (cleared: boolean) => void): void;
  onShown: {
    addListener(callback: (notificationId: string) => void): void;
    removeListener(callback: (notificationId: string) => void): void;
  };
}

interface ChromeStorageArea {
  get(keys: string | string[], callback: (values: Record<string, unknown>) => void): void;
  set(items: Record<string, unknown>, callback?: () => void): void;
}

interface ChromeActionApi {
  setBadgeText(details: { text: string }, callback?: () => void): void;
  setBadgeBackgroundColor(details: { color: string }, callback?: () => void): void;
}

interface ChromeRuntimeApi {
  getManifest(): { version?: string };
}

declare global {
  // eslint-disable-next-line no-var
  var chrome: {
    notifications: ChromeNotificationsApi;
    storage: { local: ChromeStorageArea };
    action: ChromeActionApi;
    runtime: ChromeRuntimeApi;
  };
}

export {};