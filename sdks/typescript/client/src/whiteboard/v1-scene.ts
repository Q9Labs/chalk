import type { ChalkWhiteboardV1Element, ChalkWhiteboardV1Event } from "./types";

type Snapshot = Extract<ChalkWhiteboardV1Event, { readonly type: "snapshot" }>;
export type WhiteboardV1SceneChange = { readonly sceneId: string; readonly revision: string; readonly elements: readonly ChalkWhiteboardV1Element[] };

/**
 * The scene this connection has been told about: the last snapshot with every later change folded in. Each change moves
 * the scene on by exactly one revision, so a skipped number means a change went missing and the copy can't be trusted.
 * It is empty while a snapshot is still owed.
 */
export class WhiteboardV1Scene {
  #snapshot: Snapshot | null = null;
  #revision = 0n;
  readonly #elements = new Map<string, ChalkWhiteboardV1Element>();
  #stale = false;
  /** Own commits whose receipt arrived ahead of older changes that Sync still had queued for this socket. */
  readonly #early = new Map<bigint, WhiteboardV1SceneChange>();

  replace(snapshot: Snapshot): void {
    this.discard();
    this.#snapshot = snapshot;
    this.#revision = BigInt(snapshot.revision);
    for (const element of snapshot.elements) this.#elements.set(element.id, element);
  }

  discard(): void {
    this.#snapshot = null;
    this.#elements.clear();
    this.#stale = false;
    this.#early.clear();
  }

  snapshot(): Snapshot | null {
    if (this.#snapshot && this.#stale) {
      this.#snapshot = { ...this.#snapshot, revision: this.#revision.toString(), elements: [...this.#elements.values()].sort(compareElements) };
      this.#stale = false;
    }
    return this.#snapshot;
  }

  /** Folds in one change from Sync and returns the changes listeners need, in order. Null means a change went missing. */
  advance(change: WhiteboardV1SceneChange, maySkip: boolean): readonly WhiteboardV1SceneChange[] | null {
    if (!this.#snapshot) return [change];
    const revision = BigInt(change.revision);
    if (change.sceneId !== this.#snapshot.sceneId || (revision > this.#revision + 1n && !maySkip)) {
      this.discard();
      return null;
    }
    if (revision <= this.#revision) return [change];
    this.#fold(change, revision);
    const early = this.#early.get(revision + 1n);
    return early ? [change, ...(this.advance(early, maySkip) ?? [])] : [change];
  }

  /** Sync does not send a writer its own change back when the receipt is the next revision, so the receipt stands in for it. */
  commit(change: WhiteboardV1SceneChange): readonly WhiteboardV1SceneChange[] {
    if (change.sceneId !== this.#snapshot?.sceneId) return [];
    const revision = BigInt(change.revision);
    if (revision === this.#revision + 1n) return this.advance(change, false) ?? [];
    if (revision > this.#revision) this.#early.set(revision, change);
    return [];
  }

  #fold(change: WhiteboardV1SceneChange, revision: bigint): void {
    for (const element of change.elements) {
      const held = this.#elements.get(element.id);
      if (!held || wins(element, held)) this.#elements.set(element.id, element);
    }
    this.#early.delete(revision);
    this.#revision = revision;
    this.#stale = true;
  }
}

/** The merge Sync and the board use: the higher version wins, and the lower nonce breaks a tie. */
function wins(candidate: ChalkWhiteboardV1Element, held: ChalkWhiteboardV1Element): boolean {
  return candidate.version === held.version ? candidate.versionNonce < held.versionNonce : candidate.version > held.version;
}

/** Snapshots list elements by order key, then id, compared as plain strings. */
function compareElements(left: ChalkWhiteboardV1Element, right: ChalkWhiteboardV1Element): number {
  if (left.index !== right.index) return left.index < right.index ? -1 : 1;
  return left.id < right.id ? -1 : 1;
}
