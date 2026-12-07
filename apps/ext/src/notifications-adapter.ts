/**
 * MV3 notifications + badge capture adapter.
 *
 * Implements the core's CaptureAdapter interface on top of the chrome
 * notifications API: every `chrome.notifications.onShown` event is looked up,
 * converted into a NewInterruptEvent (app = notification appId, sender =
 * title, body hashed to a stable placeholder), and emitted to the sink.
 *
 * The chrome APIs are injected as ports so the adapter stays testable with
 * fakes and never imports the real `chrome` global.
 */

import { BaseAdapter, type NewInterruptEvent } from "@pingledger/core";

/** A notification as returned by chrome.notifications.get(). */
export interface ChromeNotificationLike {
  id: string;
  appId?: string;
  title?: string;
  message?: string;
}

/** The notifications API surface we use, injected as a port. */
export interface NotificationsPort {
  get(
    notificationId: string,
    callback: (notification: ChromeNotificationLike | undefined) => void,
  ): void;
  clear(notificationId: string, callback?: (cleared: boolean) => void): void;
  onShown: {
    addListener(callback: (notificationId: string) => void): void;
    removeListener(callback: (notificationId: string) => void): void;
  };
}

/** The badge API surface we use, injected as a port. */
export interface BadgePort {
  setBadgeText(details: { text: string }, callback?: () => void): void;
  setBadgeBackgroundColor(details: { color: string }, callback?: () => void): void;
}

/**
 * Deterministic body hash: the extension never sees full bodies, so we hash
 * the message text with a tiny FNV-1a and render it as 16 hex chars. This is
 * only used for clustering fingerprints, not for security.
 */
export function hashBody(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0").repeat(2);
}

/** Convert one chrome notification into a ledger event input. */
export function notificationToEvent(
  notification: ChromeNotificationLike,
  source: string,
): NewInterruptEvent {
  const app = notification.appId && notification.appId !== "" ? notification.appId : "browser";
  const sender = notification.title && notification.title !== "" ? notification.title : "unknown";
  const title = notification.title && notification.title !== "" ? notification.title : notification.id;
  const message = notification.message ?? "";
  return {
    app,
    sender,
    title,
    bodyHash: message === "" ? "" : hashBody(message),
    task: null,
    source,
  };
}

export class NotificationsCaptureAdapter extends BaseAdapter {
  private readonly port: NotificationsPort;
  private readonly badge: BadgePort | null;
  private captured = 0;

  constructor(port: NotificationsPort, badge: BadgePort | null = null, name = "ext") {
    super(name);
    this.port = port;
    this.badge = badge;
  }

  /** Total events captured since construction. */
  get count(): number {
    return this.captured;
  }

  protected override onStart(): void {
    this.port.onShown.addListener(this.onShown);
    if (this.badge) {
      this.badge.setBadgeBackgroundColor({ color: "#4b5563" });
    }
  }

  protected override onStop(): void {
    this.port.onShown.removeListener(this.onShown);
  }

  private readonly onShown = (notificationId: string): void => {
    this.port.get(notificationId, (notification) => {
      if (!notification) return;
      const event = notificationToEvent(notification, this.name);
      if (this.emit(event)) {
        this.captured += 1;
        this.updateBadge();
        // Clear the notification so it does not linger in the tray.
        this.port.clear(notificationId);
      }
    });
  };

  private updateBadge(): void {
    if (!this.badge) return;
    const text = this.captured > 99 ? "99+" : String(this.captured);
    this.badge.setBadgeText({ text });
  }
}

/** Build an adapter bound to the real chrome APIs. */
export function realNotificationsAdapter(): NotificationsCaptureAdapter {
  return new NotificationsCaptureAdapter(chrome.notifications, chrome.action);
}