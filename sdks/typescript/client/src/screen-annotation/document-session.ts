import type { ConnectionPorts } from "../connection";
import { annotationFailureReporter, type AnnotationFailureConnection } from "./failure-report";
import type { DocumentAnnotationClient, DocumentAnnotationTarget, DocumentAnnotationWatch, ScreenAnnotationCommand, ScreenAnnotationCursor, ScreenAnnotationDraft, ScreenAnnotationResult, ScreenAnnotationSnapshot, ScreenAnnotationTarget, DocumentAnnotationState } from "./index";

type DocumentAnnotationPorts = { readonly sync: Pick<ConnectionPorts["sync"], "documentAnnotation"> & Partial<Pick<ConnectionPorts["sync"], "getSnapshot">> };

const unavailable: ScreenAnnotationSnapshot<DocumentAnnotationState> = { status: "unavailable" };

/** Stable SpaceClient facade. It keeps the watched page across Sync port replacements. */
export class DocumentAnnotationSession implements DocumentAnnotationClient {
  readonly #listeners = new Set<() => void>();
  readonly #unsubscribePorts: () => void;
  #replica: ConnectionPorts["sync"]["documentAnnotation"];
  #sync: DocumentAnnotationPorts["sync"] | undefined;
  #unbind: (() => void) | undefined;
  readonly #reportFailure: ReturnType<typeof annotationFailureReporter>;
  readonly #watches: { target: DocumentAnnotationTarget }[] = [];
  #target: DocumentAnnotationTarget | null = null;
  #settling = false;

  constructor(connection: AnnotationFailureConnection & { readonly subscribePorts: (listener: (ports: DocumentAnnotationPorts | null) => void) => () => void }) {
    this.#reportFailure = annotationFailureReporter(connection, "document");
    this.#unsubscribePorts = connection.subscribePorts((ports) => this.#bind(ports));
  }

  getSnapshot = () => this.#replica?.getSnapshot() ?? unavailable;
  serverNowMs = () => this.#replica?.serverNowMs() ?? Date.now();
  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };
  dispatch = async (target: ScreenAnnotationTarget, command: ScreenAnnotationCommand): Promise<ScreenAnnotationResult> => {
    const result = (await this.#replica?.dispatch(target, command)) ?? ({ kind: "unavailable" } as const);
    this.#reportFailure(command, result, this.#sync);
    return result;
  };
  setPresence = (target: ScreenAnnotationTarget, cursor: ScreenAnnotationCursor | null, draft: ScreenAnnotationDraft | null) => this.#replica?.setPresence(target, cursor, draft);
  watch = (target: DocumentAnnotationTarget): DocumentAnnotationWatch => {
    const watch = { target };
    this.#watches.push(watch);
    this.#settle();
    return {
      show: (next) => {
        watch.target = next;
        this.#settle();
      },
      release: () => {
        const index = this.#watches.indexOf(watch);
        if (index >= 0) this.#watches.splice(index, 1);
        this.#settle();
      },
    };
  };

  dispose(): void {
    this.#unsubscribePorts();
    this.#bind(null);
    this.#listeners.clear();
  }

  #bind(ports: DocumentAnnotationPorts | null): void {
    this.#unbind?.();
    this.#unbind = undefined;
    const replica = ports?.sync.documentAnnotation;
    this.#replica = replica;
    this.#sync = ports?.sync;
    if (replica) {
      replica.watch(this.#target);
      this.#unbind = replica.subscribe(() => this.#emit());
    }
    this.#emit();
  }

  /** Several views can change in one React commit; send only where they settle. */
  #settle(): void {
    if (this.#settling) return;
    this.#settling = true;
    queueMicrotask(() => {
      this.#settling = false;
      this.#target = this.#watches.at(-1)?.target ?? null;
      this.#replica?.watch(this.#target);
    });
  }

  #emit(): void {
    for (const listener of this.#listeners) listener();
  }
}
