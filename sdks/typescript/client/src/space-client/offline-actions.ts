import { Effect, Scope } from "effect";
import type { AccessSubject } from "../access/grant";
import { browserOfflineActionsStorage, decodeOfflineActions, OFFLINE_ACTION_MAX_AGE_MS, type OfflineActionsStorage, type StoredOfflineAction } from "./offline-actions-storage";
import type { ConnectionLifecycleCapability, ConnectionPorts } from "../connection";
import { reportChatSend } from "./chat-send-report";
import { validateChatMessage } from "./chat-controller-helpers";
import { SpaceClientError } from "./errors";
import { SpaceStore } from "./store";
import { V1SyncError } from "../sync/v1-error";
import type { OfflineActionKind, OfflineActionsPolicy, OfflineSlice } from "./types";

type Waiter = { readonly action: StoredOfflineAction; readonly resume: (effect: Effect.Effect<void, SpaceClientError>) => void };

/** Public controller: the user decides what happens to actions held while offline. */
export type OfflineActionsControllerEffects = {
  readonly send: () => Effect.Effect<void>;
  readonly discard: () => Effect.Effect<void>;
  readonly setPolicy: (policy: OfflineActionsPolicy) => Effect.Effect<void>;
  readonly dispose: () => void;
};

type HeldAction = { readonly kind: OfflineActionKind; readonly text?: string; readonly reaction?: import("./types").ChatReactionInput; readonly clientMessageId?: string; readonly attachments?: import("./types").ChatSendInput["attachments"] };

/** Internal seam used by the chat and participants controllers. */
export type OfflineActionsHold = {
  /** Returns the held version of `run`, or null when Sync can take it now and nothing is waiting. */
  readonly hold: <A, E>(input: HeldAction, run: () => Effect.Effect<A, E>) => Effect.Effect<A, E | SpaceClientError> | null;
};

const NOTICE_SCOPE_CHANGED = "Changes you made offline weren’t sent because the call changed.";
const NOTICE_CONNECTION_ENDED = "Changes you made offline weren’t sent because the call ended.";
const NOTICE_EXPIRED = "Some changes you made offline were too old to send. They are kept for up to 24 hours.";
const sameSubject = (current: AccessSubject | null, saved: AccessSubject | null): boolean =>
  !!current && !!saved && current.tenantId === saved.tenantId && current.spaceId === saved.spaceId && current.episodeId === saved.episodeId && current.participantId === saved.participantId && current.participantGeneration === saved.participantGeneration;

const terminalConnection = (snapshot: ReturnType<ConnectionLifecycleCapability["getSnapshot"]>): boolean => snapshot.state === "left" || snapshot.state === "leaving" || (snapshot.state === "failed" && !snapshot.failure?.recoverable);
const validStoredAction = (action: StoredOfflineAction, now: number): boolean =>
  (action.kind !== "chat_reaction" || action.reaction !== undefined) &&
  Number.isFinite(action.queuedAt) &&
  action.queuedAt <= now &&
  (action.kind !== "chat_message" || (!!action.clientMessageId && action.text !== null && validateChatMessage({ text: action.text, attachments: action.attachments }) === null));

/**
 * Runs an action now, or once the connection is back when Sync cannot take it. The socket can also close before Sync has
 * answered; then the action waits and runs again, so only pass one that Sync recognizes when it comes a second time.
 */
export function deliver<A, E>(offline: OfflineActionsHold | undefined, action: HeldAction, run: () => Effect.Effect<A, E>, onHeld?: () => void): Effect.Effect<A, E | SpaceClientError> {
  const attempt = (): Effect.Effect<A, E | SpaceClientError> => run().pipe(Effect.catch((cause) => (cause instanceof V1SyncError && cause.code === "disconnected_before_delivery" && hold()) || Effect.fail(cause)));
  const hold = () => {
    const held = offline?.hold(action, attempt);
    if (held) onHeld?.();
    return held;
  };
  return hold() ?? attempt();
}

const discardedError = () => new SpaceClientError({ code: "offline.discarded", recoverable: false, message: "This action was not sent." });

/** Holds actions taken while the connection is reconnecting, then applies the policy once it is live again. */
export const makeOfflineActions = (input: { readonly connection: ConnectionLifecycleCapability; readonly store: SpaceStore; readonly storage?: OfflineActionsStorage; readonly storageKey?: string }): Effect.Effect<OfflineActionsControllerEffects & OfflineActionsHold, never, Scope.Scope> =>
  Effect.gen(function* () {
    const runtime = new OfflineActionsRuntime(input.connection, input.store, input.storage ?? browserOfflineActionsStorage(), input.storageKey);
    yield* Effect.addFinalizer(() => Effect.sync(() => runtime.dispose()));
    return runtime;
  });

class OfflineActionsRuntime implements OfflineActionsControllerEffects, OfflineActionsHold {
  readonly #connection: ConnectionLifecycleCapability;
  readonly #store: SpaceStore;
  readonly #unsubscribe: readonly (() => void)[];
  #ports: ConnectionPorts | null = null;
  #waiters: readonly Waiter[] = [];
  #decisionNeeded = false;
  #policy: OfflineActionsPolicy = "send";
  #policyExplicit = false;
  #restored = false;
  #subject: AccessSubject | null = null;
  #notice: string | undefined;
  readonly #storage: OfflineActionsStorage | undefined;
  readonly #storageKey: string;

  constructor(connection: ConnectionLifecycleCapability, store: SpaceStore, storage?: OfflineActionsStorage, storageKey = "chalk:offline-actions") {
    this.#connection = connection;
    this.#store = store;
    this.#storage = storage;
    this.#storageKey = storageKey;
    this.#unsubscribe = [connection.subscribePorts((ports) => (this.#ports = ports)), connection.subscribe(() => this.#connectionChanged())];
    this.#connectionChanged();
  }

  send = (): Effect.Effect<void> => Effect.sync(() => this.#settle("send"));
  discard = (): Effect.Effect<void> => Effect.sync(() => this.#settle("discard"));
  setPolicy = (policy: OfflineActionsPolicy): Effect.Effect<void> =>
    Effect.sync(() => {
      this.#policyExplicit = true;
      this.#policy = policy;
      if (this.#decisionNeeded && policy !== "ask") this.#settle(policy);
      else this.#publish();
    });

  hold = <A, E>(input: HeldAction, run: () => Effect.Effect<A, E>): Effect.Effect<A, E | SpaceClientError> | null => {
    const { state, subject: queuedSubject } = this.#connection.getSnapshot();
    const waits = state === "reconnecting" || (state === "live" && !this.#canSend());
    if (!waits && !this.#decisionNeeded) return null;
    const action: StoredOfflineAction = Object.freeze({ ...input, id: this.#connection.createId(), text: input.text ?? null, queuedAt: this.#connection.nowUnsafe() });
    return Effect.callback<void, SpaceClientError>((resume) => {
      if (this.#waiters.length === 0) this.#subject = queuedSubject;
      this.#notice = undefined;
      this.#waiters = [...this.#waiters, { action, resume }];
      this.#persist();
      this.#publish();
      return Effect.sync(() => this.#drop(action.id));
    }).pipe(Effect.andThen(Effect.suspend((): Effect.Effect<A, E | SpaceClientError> => (sameSubject(this.#connection.getSnapshot().subject, queuedSubject) ? run() : Effect.fail(discardedError())))));
  };

  dispose(): void {
    for (const unsubscribe of this.#unsubscribe) unsubscribe();
    // Disposal can be a page teardown. Keep durable actions for the next instance.
    const waiters = this.#waiters;
    this.#waiters = [];
    for (const waiter of waiters) waiter.resume(Effect.fail(discardedError()));
  }

  /** The connection counts as live for a moment after the socket is lost, so its state alone does not say it. */
  #canSend(): boolean {
    return this.#connection.getSnapshot().state === "live" && this.#ports?.sync.getSnapshot().connection.phase === "live";
  }

  #connectionChanged(): void {
    const snapshot = this.#connection.getSnapshot();
    const live = this.#canSend();
    // A reload while offline can fail before fresh access arrives. Keep the queue for retry.
    const terminal = terminalConnection(snapshot);
    if (live) this.#restore();
    if (this.#waiters.length === 0) {
      if (terminal) this.#discardSaved();
      return;
    }
    if (live) {
      if (!this.#validScope()) {
        this.#notice = NOTICE_SCOPE_CHANGED;
        this.#settle("discard");
        return;
      }
      if (this.#policy === "ask") {
        this.#decisionNeeded = true;
        this.#publish();
      } else this.#settle(this.#policy);
    } else if (terminal) {
      this.#notice = NOTICE_CONNECTION_ENDED;
      this.#settle("discard");
      this.#clearStorage();
    }
  }

  #settle(decision: "send" | "discard"): void {
    if (decision === "send" && !this.#canSend()) return;
    if (decision === "send" && !this.#validScope()) {
      this.#notice = NOTICE_SCOPE_CHANGED;
      decision = "discard";
    }
    // Retire before dispatch: a crash after dispatch must never cause a replay.
    if (!this.#clearStorage() && this.#storage) {
      this.#notice = "Changes you made offline couldn’t be sent safely. Try them again when storage is available.";
      this.#publish();
      return;
    }
    const waiters = this.#waiters;
    this.#waiters = [];
    this.#decisionNeeded = false;
    this.#publish();
    for (const waiter of waiters) this.#resumeWaiter(waiter, decision);
    this.#publish();
  }

  #drop(id: string): void {
    const next = this.#waiters.filter((waiter) => waiter.action.id !== id);
    if (next.length === this.#waiters.length) return;
    this.#waiters = next;
    this.#persist();
    if (next.length === 0) this.#decisionNeeded = false;
    this.#publish();
  }

  #validScope(): boolean {
    return sameSubject(this.#connection.getSnapshot().subject, this.#subject);
  }

  #clearStorage(): boolean {
    try {
      this.#storage?.removeItem(this.#storageKey);
      return true;
    } catch {
      return false;
    }
  }

  #persist(): void {
    if (!this.#storage || !this.#subject) return;
    try {
      if (this.#waiters.length === 0) this.#storage.removeItem(this.#storageKey);
      else this.#storage.setItem(this.#storageKey, JSON.stringify({ version: 1, subject: this.#subject, actions: this.#waiters.map(({ action }) => action) }));
    } catch {
      this.#notice = "Changes you made offline are waiting but couldn’t be saved. Keep this page open.";
    }
  }

  #restore(): void {
    if (this.#restored || !this.#connection.getSnapshot().subject) return;
    this.#restored = true;
    if (this.#waiters.length > 0) return;
    const saved = this.#readStored();
    if (!saved) return;
    this.#subject = saved.subject;
    if (!this.#validScope()) {
      this.#notice = NOTICE_SCOPE_CHANGED;
      this.#clearStorage();
      this.#publish();
      return;
    }
    const actions = saved.actions.filter((action) => this.#connection.nowUnsafe() - action.queuedAt < OFFLINE_ACTION_MAX_AGE_MS);
    if (actions.length !== saved.actions.length) this.#notice = NOTICE_EXPIRED;
    if (!this.#policyExplicit) this.#policy = "ask";
    const restoredSubject = saved.subject;
    this.#waiters = actions.map((action) => ({
      action,
      resume: (permission) => {
        let ports: ConnectionPorts | null = null;
        const message = action.kind === "chat_message" ? { text: action.text ?? "", clientMessageId: action.clientMessageId ?? action.id, attachments: action.attachments ?? [] } : null;
        const report = message && reportChatSend(this.#connection, () => ports, message);
        const command = this.#connection.runCommand((live) => {
          const { sync } = (ports = live);
          return Effect.tryPromise({
            try: () => (action.kind === "chat_reaction" && action.reaction ? sync.reactToChatMessage(action.reaction).then(() => undefined) : message ? (report?.attempted(), sync.sendChatMessage(message).then(() => undefined)) : sync.setHandRaised(action.kind === "hand_raise")),
            catch: (cause) => report?.failed(cause, discardedError()) ?? discardedError(),
          });
        });
        void Effect.runPromiseExit(
          permission.pipe(
            Effect.andThen(
              Effect.suspend(() => (sameSubject(this.#connection.getSnapshot().subject, restoredSubject) ? (report ? report.track("queued", command) : command) : Effect.fail(discardedError()))).pipe(
                Effect.tapError(() =>
                  Effect.sync(() => {
                    this.#notice = "A change you made offline wasn’t sent. Try it again.";
                    this.#publish();
                  }),
                ),
              ),
            ),
          ),
        );
      },
    }));
    this.#persist();
    this.#publish();
  }

  #resumeWaiter(waiter: Waiter, decision: "send" | "discard"): void {
    const expired = this.#connection.nowUnsafe() - waiter.action.queuedAt >= OFFLINE_ACTION_MAX_AGE_MS;
    if (expired) this.#notice = NOTICE_EXPIRED;
    waiter.resume(decision === "send" && !expired ? Effect.void : Effect.fail(discardedError()));
  }

  #discardSaved(): void {
    try {
      if (!this.#storage?.getItem(this.#storageKey)) return;
      this.#notice = NOTICE_CONNECTION_ENDED;
      this.#clearStorage();
    } catch {
      this.#notice = "Saved offline changes couldn’t be read, so they won’t be sent.";
    }
    this.#publish();
  }

  #readStored(): ReturnType<typeof decodeOfflineActions> | null {
    try {
      const raw = this.#storage?.getItem(this.#storageKey);
      if (!raw) return null;
      const saved = decodeOfflineActions(JSON.parse(raw));
      if (saved.actions.some((action) => !validStoredAction(action, this.#connection.nowUnsafe()))) throw new Error("Invalid offline action");
      return saved;
    } catch {
      this.#clearStorage();
      return null;
    }
  }

  #publish(): void {
    const slice: OfflineSlice = Object.freeze({ pending: Object.freeze(this.#waiters.map((waiter) => waiter.action)), decisionNeeded: this.#decisionNeeded, policy: this.#policy, ...(this.#notice ? { notice: this.#notice } : {}) });
    this.#store.update("offline", slice);
  }
}
