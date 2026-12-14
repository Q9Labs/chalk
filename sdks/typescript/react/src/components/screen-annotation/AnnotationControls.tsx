import type { ScreenAnnotationClient, ScreenAnnotationCommand, ScreenAnnotationPresence, ScreenAnnotationState, ScreenShareCapture } from "@q9labsai/chalk-client";
import PencilEdit02Icon from "@hugeicons/core-free-icons/PencilEdit02Icon";
import { HugeiconsIcon } from "@hugeicons/react";
import { useState } from "react";
import { createPortal } from "react-dom";
import { usePhoneCall } from "../../internal/call-width";
import { DrawButton, DrawEntry, SharerTitle, WhoCanDrawMenu, type AnnotationPerson } from "./AnnotationAccess";
import { AnnotationHelperOffer } from "./AnnotationHelperOffer";
import { AnnotationPictureInPicture, MarksWindow, usePictureInPicture, type PictureInPicture } from "./AnnotationPictureInPicture";
import { AnnotationStyles } from "./AnnotationStyles";
import { AnnotationTabCue } from "./AnnotationTabCue";
import { ScreenAnnotationToolbar } from "./ScreenAnnotationToolbar";
import type { AnnotationBrush, ScreenAnnotationHelper } from "./model";
import type { useAnnotationActions } from "./use-annotation-actions";

const noPeople: readonly AnnotationPerson[] = [];

export type Presentation = { readonly client: ScreenAnnotationClient; readonly state: ScreenAnnotationState; readonly presence: readonly ScreenAnnotationPresence[]; readonly fontUrl?: string };

export function AnnotationDock({ isLocal, feedback, children }: { readonly isLocal: boolean; readonly feedback: ReturnType<typeof useAnnotationActions>["feedback"]; readonly children: React.ReactNode }) {
  return (
    <div data-part="screen-annotation-controls" className="chalk-ann-dock" data-local={isLocal ? "" : undefined}>
      <AnnotationStyles />
      <AnnotationFeedback feedback={feedback} />
      {children}
    </div>
  );
}

type DrawingTools = {
  readonly drawing: boolean;
  readonly brush: AnnotationBrush;
  readonly onBrushChange: (brush: AnnotationBrush) => void;
  readonly onToolsOpenChange: (open: boolean) => void;
  readonly exportActions: ReturnType<typeof useAnnotationActions>;
  readonly run: (action: ScreenAnnotationCommand) => void;
};

/** The drawing tools in a share header. Escape or Done puts them away. */
function HeaderTools({ state, brush, onBrushChange, onToolsOpenChange, exportActions, run }: Omit<DrawingTools, "drawing"> & { readonly state: ScreenAnnotationState }) {
  const phone = usePhoneCall();
  const { busy, saveFrame, downloadFrame } = exportActions;
  return (
    <div className="contents" onKeyDown={(event) => event.key === "Escape" && onToolsOpenChange(false)}>
      <ScreenAnnotationToolbar brush={brush} defaultColor={state.access.default_color} phone={phone} busy={busy} onBrushChange={onBrushChange} onCommand={run} onSave={saveFrame} onDownload={downloadFrame} onDone={() => onToolsOpenChange(false)} />
    </div>
  );
}

export function ViewerControls({
  host,
  client,
  state,
  actorId,
  sharerName,
  ...tools
}: DrawingTools & {
  readonly host?: HTMLElement | null;
  readonly client: ScreenAnnotationClient;
  readonly state: ScreenAnnotationState;
  readonly actorId: string;
  readonly sharerName: string;
}) {
  if (!host) return null;
  return createPortal(tools.drawing ? <HeaderTools state={state} {...tools} /> : <DrawEntry client={client} state={state} actorId={actorId} sharerName={sharerName} onDraw={() => tools.onToolsOpenChange(true)} onRequest={() => tools.run({ kind: "request_draw" })} />, host);
}

/**
 * The sharer's header. A tab share shows the marks in this call, so the sharer may draw there too.
 * A window or screen share does not, so while someone draws it offers the marks window, then Chalk Helper, then a tab share.
 */
export function SharerControls({
  titleHost,
  policyHost,
  noticeHost,
  presentation,
  actorId,
  people = noPeople,
  track,
  capture,
  safePreview,
  canDrawHere,
  helper,
  ...tools
}: DrawingTools & {
  readonly titleHost?: HTMLElement | null;
  readonly policyHost?: HTMLElement | null;
  readonly noticeHost?: HTMLElement | null;
  readonly presentation: Presentation;
  readonly actorId: string;
  readonly people?: readonly AnnotationPerson[];
  readonly track: MediaStreamTrack;
  readonly capture?: ScreenShareCapture;
  readonly safePreview: boolean;
  /** The sharer may draw, and this preview is a tab share's, which shows the marks. */
  readonly canDrawHere: boolean;
  readonly helper?: ScreenAnnotationHelper;
}) {
  const pip = usePictureInPicture();
  const [helperOpen, setHelperOpen] = useState(false);
  const [helperShowing, setHelperShowing] = useState(false);
  const { client, state, presence } = presentation;
  const reach = useMarksReach({ surface: capture?.surface, helper, safePreview, helperShowing, pip, onOpenHelper: () => setHelperOpen(true) });
  return (
    <>
      <AnnotationTabCue client={client} publicationId={state.layer.publication_id} sharerId={state.layer.sharer_id} />
      <MarksWindow {...presentation} pip={pip} viewerId={actorId} track={track} />
      {helper && noticeHost ? createPortal(<AnnotationHelperOffer client={client} state={state} actorId={actorId} helper={helper} capture={capture} open={helperOpen} onOpenChange={setHelperOpen} onShowing={setHelperShowing} />, noticeHost) : null}
      {titleHost ? createPortal(<SharerTitle client={client} state={state} presence={presence} actorId={actorId} people={people} helperShowing={helperShowing} command={tools.run} onSeeMarks={reach.seeMarks} marksHint={reach.hint} />, titleHost) : null}
      {policyHost
        ? createPortal(tools.drawing ? <HeaderTools state={state} {...tools} /> : <SharerButtons state={state} pip={pip} reach={reach} safePreview={safePreview} helperShowing={helperShowing} canDrawHere={canDrawHere} onOpenHelper={() => setHelperOpen(true)} {...tools} />, policyHost)
        : null}
    </>
  );
}

type MarksReach = {
  /** The marks window can pop out of this share. */
  readonly canPopOut: boolean;
  readonly helperOffered: boolean;
  readonly seeMarks?: () => void;
  readonly hint?: string;
};

/** How this sharer can see someone's marks: their own tab preview, the marks window, Chalk Helper, or, with none of these, a tab share. */
function useMarksReach({
  surface,
  helper,
  safePreview,
  helperShowing,
  pip,
  onOpenHelper,
}: {
  readonly surface: ScreenShareCapture["surface"] | undefined;
  readonly helper?: ScreenAnnotationHelper;
  readonly safePreview: boolean;
  readonly helperShowing: boolean;
  readonly pip: PictureInPicture;
  readonly onOpenHelper: () => void;
}): MarksReach {
  const phone = usePhoneCall();
  const canPopOut = !phone && (surface === "browser" || surface === "window");
  const helperOffered = Boolean(helper?.installUrl) && surface !== "browser";
  const hidden = !phone && !safePreview && !helperShowing && !pip.popup;
  if (!hidden) return { canPopOut, helperOffered };
  if (canPopOut && pip.supported) return { canPopOut, helperOffered, seeMarks: pip.show };
  if (helperOffered) return { canPopOut, helperOffered, seeMarks: onOpenHelper };
  return { canPopOut, helperOffered, hint: "share a tab to see marks" };
}

/** The sharer's buttons while they are not drawing. */
function SharerButtons({
  state,
  pip,
  reach,
  safePreview,
  helperShowing,
  canDrawHere,
  onOpenHelper,
  run,
  onToolsOpenChange,
}: Pick<DrawingTools, "run" | "onToolsOpenChange"> & {
  readonly state: ScreenAnnotationState;
  readonly pip: PictureInPicture;
  readonly reach: MarksReach;
  readonly safePreview: boolean;
  readonly helperShowing: boolean;
  readonly canDrawHere: boolean;
  readonly onOpenHelper: () => void;
}) {
  const phone = usePhoneCall();
  return (
    <>
      <WhoCanDrawMenu state={state} command={run} />
      {reach.canPopOut ? <AnnotationPictureInPicture pip={pip} inTab={safePreview} helperAvailable={reach.helperOffered} /> : null}
      {reach.helperOffered && !helperShowing && !phone ? (
        <button type="button" className="chalk-ann-pill" data-helper-hide="" onClick={onOpenHelper}>
          <HugeiconsIcon icon={PencilEdit02Icon} size={16} aria-hidden="true" />
          Show on my screen
        </button>
      ) : null}
      {canDrawHere ? <DrawButton onDraw={() => onToolsOpenChange(true)} /> : null}
    </>
  );
}

function AnnotationFeedback({ feedback }: { readonly feedback: ReturnType<typeof useAnnotationActions>["feedback"] }) {
  if (!feedback) return null;
  return (
    <p role={feedback.error ? "alert" : "status"} className="chalk-ann-chip" data-tone={feedback.error ? "error" : undefined}>
      {feedback.message}
    </p>
  );
}
