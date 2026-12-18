import type { DocumentAnnotationClient, DocumentAnnotationState, DocumentAnnotationWatch, ScreenAnnotationCommand, ScreenAnnotationPresence } from "@q9labsai/chalk-client";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { usePhoneCall } from "../../internal/call-width";
import { DrawEntry, SharerTitle, WhoCanDrawMenu, type AnnotationPerson } from "./AnnotationAccess";
import { AnnotationDock } from "./AnnotationControls";
import { AnnotationInk } from "./ScreenAnnotationLayer";
import { ScreenAnnotationToolbar } from "./ScreenAnnotationToolbar";
import { canDraw, defaultBrush, type AnnotationMedia } from "./model";
import { useAnnotationCommand } from "./use-annotation-actions";

export interface DocumentAnnotationHosts {
  /** Covers exactly the page image. */
  readonly ink: HTMLElement | null;
  /** In the Document header: Draw, Ask to draw, and the presenter's Who can draw. */
  readonly entry: HTMLElement | null;
  /** The page area, which holds the floating drawing tools. */
  readonly dock: HTMLElement | null;
}

export interface DocumentAnnotationSurfaceProps {
  readonly client: DocumentAnnotationClient;
  readonly documentId: string;
  readonly page: number;
  readonly presenterName: string;
  readonly actorId: string;
  readonly actorName: string;
  /** Names for Ask first requests. */
  readonly people: readonly Pick<AnnotationPerson, "id" | "name">[];
  readonly fontUrl?: string;
  /** The page is zoomed past fit, so a swipe has to scroll it. */
  readonly zoomed?: boolean;
  readonly hosts: DocumentAnnotationHosts;
}

/** Marks on the Document page this person is looking at. Everyone who may draw draws in their own colour; the presenter moderates. */
export default function DocumentAnnotationSurface({ client, documentId, page, ...props }: DocumentAnnotationSurfaceProps): React.JSX.Element | null {
  const watch = useRef<DocumentAnnotationWatch | null>(null);
  // ast-grep-ignore: chalk.forbid-sdk-use-effect-tsx -- [subscription] Sync projects one watched page per connection. A page turn moves this view's watch without taking it from a view opened later.
  useEffect(() => {
    const target = { document_id: documentId, page };
    if (watch.current) watch.current.show(target);
    else watch.current = client.watch(target);
  }, [client, documentId, page]);
  // ast-grep-ignore: chalk.forbid-sdk-use-effect-tsx -- [subscription] Release the watch when this view closes.
  useEffect(
    () => () => {
      watch.current?.release();
      watch.current = null;
    },
    [client],
  );
  const snapshot = useSyncExternalStore(
    (listener) => client.subscribe(listener),
    () => client.getSnapshot(),
    () => client.getSnapshot(),
  );
  const state = snapshot.status === "ready" ? snapshot.state : null;
  if (!state || state.layer.document_id !== documentId || state.layer.page !== page) return null;
  return <PageAnnotation key={state.layer.layer_id} {...props} client={client} state={state} presence={snapshot.status === "ready" ? snapshot.presence : []} />;
}

function PageAnnotation({
  client,
  state,
  presence,
  presenterName,
  actorId,
  actorName,
  people,
  fontUrl,
  zoomed = false,
  hosts,
}: Omit<DocumentAnnotationSurfaceProps, "documentId" | "page"> & {
  readonly state: DocumentAnnotationState;
  readonly presence: readonly ScreenAnnotationPresence[];
}): React.JSX.Element {
  const phone = usePhoneCall();
  // Marks on a page stay until someone erases them, so turning pages back finds them.
  const [brush, setBrush] = useState(defaultBrush);
  // The Board offers its tools straight away to anyone who may draw, as the blank board does.
  const [toolsOpen, setToolsOpen] = useState(() => canDraw(state, actorId));
  const { width, height } = state.layer.frame;
  const media = useMemo((): AnnotationMedia => ({ kind: "page", frame: { width, height } }), [width, height]);
  const actions = useAnnotationCommand(client, state);
  // A swipe on a zoomed page moves it, so ink there takes picking a tool first and a scroll never leaves marks by accident.
  const [moving, setMoving] = useState(zoomed);
  const [wasZoomed, setWasZoomed] = useState(zoomed);
  if (zoomed !== wasZoomed) {
    setWasZoomed(zoomed);
    setMoving(zoomed);
  }
  const drawing = toolsOpen && canDraw(state, actorId);
  const run = (command: ScreenAnnotationCommand) => void actions.command(command);
  const actor = { participant_id: actorId, display_name: actorName, color: state.access.default_color };
  const input = drawing && !(zoomed && moving) ? { actor, brush, onCommandError: actions.onMarkError, onCommandAccepted: actions.onAccepted } : undefined;
  return (
    <>
      {hosts.ink ? createPortal(<AnnotationInk client={client} state={state} presence={presence} fontUrl={fontUrl} media={media} fit="fit" input={input} />, hosts.ink) : null}
      {hosts.entry
        ? createPortal(
            <>
              {state.access.can_moderate ? <WhoCanDrawMenu state={state} command={run} compact /> : null}
              {drawing ? null : <DrawEntry client={client} state={state} actorId={actorId} sharerName={presenterName} onDraw={() => setToolsOpen(true)} onRequest={() => run({ kind: "request_draw" })} />}
            </>,
            hosts.entry,
          )
        : null}
      {hosts.dock
        ? createPortal(
            <AnnotationDock isLocal={false} feedback={actions.feedback}>
              {state.access.can_moderate ? (
                <div className="chalk-ann-float">
                  <SharerTitle client={client} state={state} presence={presence} actorId={actorId} people={people} helperShowing={false} command={run} />
                </div>
              ) : null}
              {drawing ? (
                <div className="chalk-ann-float" onKeyDown={(event) => event.key === "Escape" && setToolsOpen(false)}>
                  <ScreenAnnotationToolbar variant="board" move={zoomed ? { active: moving, onChange: setMoving } : undefined} brush={brush} defaultColor={state.access.default_color} phone={phone} onBrushChange={setBrush} onCommand={run} />
                </div>
              ) : null}
            </AnnotationDock>,
            hosts.dock,
          )
        : null}
    </>
  );
}
