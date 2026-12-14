import type { ClientFailure } from "@q9labsai/chalk-client";
import { cardStays, isDeviceAccessFailure, type DeviceAccessReason, type DeviceKind } from "./model";
import { loadDeviceAccessCard } from "./load-card";
import type { DevicePorts } from "./ports";

export interface DeviceIssue {
  readonly reason: DeviceAccessReason;
  readonly label: string;
  readonly open: boolean;
  /** A blocked microphone or camera: its card stays up until the device is allowed (`cardStays`). */
  readonly stays: boolean;
  /** A retry has run since the problem appeared and the device is still refused. */
  readonly stillBlocked: boolean;
}

type Issues = DeviceAccessSnapshot["issues"];

/** Which card comes back first when the front one goes: a blocked microphone before a blocked camera. */
const ORDER: readonly DeviceKind[] = ["microphone", "camera", "screen"];

export interface DeviceAccessSnapshot {
  readonly issues: Readonly<Partial<Record<DeviceKind, DeviceIssue>>>;
  /** The card code did not download, so a refused device needs its old toast or notice. */
  readonly unavailable: boolean;
}

/** What one device is waiting on: the newest report, the command the person can run again, and the listener that clears the card once the cause is gone. */
interface Pending {
  attempt: number;
  retry?: () => Promise<unknown>;
  stop?: () => void;
  running?: boolean;
  retried?: boolean;
  /** The person closed this card, which only a phone's sheet allows for a card that stays. It comes back with the next report. */
  dismissed?: boolean;
}

/**
 * Which device access problem each dock button has, and the listeners that notice when it is fixed.
 * A fix only clears the card: the device stays off until the person turns it on, because a permission granted in one tab reaches every tab.
 * Browser permission changes are only watched while something is subscribed.
 * One card shows at a time. A card that stays (`cardStays`) returns whenever no other card is open, until the device is allowed.
 */
export class DeviceAccessStore {
  readonly #ports: DevicePorts | undefined;
  readonly #loadCard: () => Promise<Pick<Awaited<ReturnType<typeof loadDeviceAccessCard>>, "resolveAccess">>;
  readonly #listeners = new Set<() => void>();
  readonly #pending = new Map<DeviceKind, Pending>();
  #snapshot: DeviceAccessSnapshot = { issues: {}, unavailable: false };

  /** `loadCard` is the card chunk download; only a test replaces it. */
  constructor(ports?: DevicePorts, loadCard: () => Promise<Pick<Awaited<ReturnType<typeof loadDeviceAccessCard>>, "resolveAccess">> = loadDeviceAccessCard) {
    this.#ports = ports;
    this.#loadCard = loadCard;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
      if (this.#listeners.size > 0) return;
      for (const pending of this.#pending.values()) {
        pending.attempt++;
        pending.stop?.();
      }
    };
  };

  readonly getSnapshot = (): DeviceAccessSnapshot => this.#snapshot;

  /**
   * Shows the card for a failed command and starts watching for the fix. `retry` is the exact command that failed. A failure that is not an access problem clears the old card.
   * `atJoin` marks a refusal the join carried: a join can refuse the microphone and the camera together, and the microphone's card goes in front. A command the person ran opens its own card.
   */
  async report(device: DeviceKind, failure: ClientFailure, retry: () => Promise<unknown>, options: { readonly atJoin?: boolean } = {}): Promise<void> {
    if (!isDeviceAccessFailure(failure, device)) return this.clear(device);
    const pending = this.#entry(device);
    const attempt = ++pending.attempt;
    // The card chunk carries the resolver, so a failed download is known before any card opens.
    const resolved = await this.#loadCard()
      .then(({ resolveAccess }) => resolveAccess(this.#ports, device, failure))
      .catch(() => undefined);
    if (pending.attempt !== attempt || this.#listeners.size === 0) return;
    if (resolved === undefined) return this.#set({ unavailable: true });
    if (!resolved) return this.clear(device);
    const { reason, label, watch } = resolved;
    pending.stop?.();
    pending.retry = retry;
    pending.stop = watch(() => this.clear(device));
    pending.dismissed = false;
    const stays = cardStays(device, reason);
    const issues = { ...this.#snapshot.issues, [device]: { reason, label, open: true, stays, stillBlocked: pending.retried === true } };
    // The camera refused alongside the microphone at join keeps its "!" behind the microphone's card.
    const front = options.atJoin && stays && device === "camera" && issues.microphone?.stays && issues.microphone.open ? "microphone" : device;
    this.#set({ issues: only(issues, front), unavailable: false });
  }

  /** The command worked, something else turned the device on, or the cause went away. */
  clear(device: DeviceKind): void {
    const pending = this.#entry(device);
    pending.attempt++;
    pending.stop?.();
    pending.stop = pending.retry = undefined;
    pending.retried = false;
    if (!this.#snapshot.issues[device]) return;
    const { [device]: _cleared, ...issues } = this.#snapshot.issues;
    this.#set({ issues: this.#reopen(issues) });
  }

  /** Opening a card puts it in front of any other. Closing one brings back a card that stays, if one is waiting behind it. */
  setOpen(device: DeviceKind, open: boolean): void {
    const issue = this.#snapshot.issues[device];
    if (!issue || issue.open === open) return;
    this.#entry(device).dismissed = !open;
    this.#set({ issues: open ? only(this.#snapshot.issues, device) : this.#reopen({ ...this.#snapshot.issues, [device]: { ...issue, open: false } }) });
  }

  /** Runs the failed command again. A second request while one is running is ignored. */
  async retry(device: DeviceKind): Promise<void> {
    const pending = this.#pending.get(device);
    if (!pending?.retry || pending.running) return;
    pending.running = true;
    pending.retried = true;
    try {
      await pending.retry();
    } finally {
      pending.running = false;
    }
  }

  #entry(device: DeviceKind): Pending {
    const found = this.#pending.get(device);
    if (found) return found;
    const created: Pending = { attempt: 0 };
    this.#pending.set(device, created);
    return created;
  }

  /** With no card open, the first card that stays and was not closed by the person opens again. */
  #reopen(issues: Issues): Issues {
    if (ORDER.some((device) => issues[device]?.open)) return issues;
    const next = ORDER.find((device) => issues[device]?.stays && !this.#pending.get(device)?.dismissed);
    return next ? only(issues, next) : issues;
  }

  #set(change: Partial<DeviceAccessSnapshot>): void {
    this.#snapshot = { ...this.#snapshot, ...change };
    for (const listener of this.#listeners) listener();
  }
}

/** Every issue closed except `front`, which opens. */
function only(issues: Issues, front: DeviceKind): Issues {
  const next: Partial<Record<DeviceKind, DeviceIssue>> = {};
  for (const device of ORDER) {
    const issue = issues[device];
    if (issue) next[device] = issue.open === (device === front) ? issue : { ...issue, open: device === front };
  }
  return next;
}
