import { useCallback, useState } from "react";
import type { PresentingView } from "@q9labsai/chalk-client";
import { useSpaceClient } from "../../bindings/hooks";
import { leave, shownView, type AwayView } from "./document-follow";
import { usePageScroll } from "./page-scroll";
import type { StageDocument } from "./stage-items";

export interface DocumentPlace {
  readonly page: number;
  readonly zoom: number;
  readonly following: boolean;
  readonly turn: (page: number) => void;
  readonly zoomTo: (zoom: number) => void;
  readonly backToPresenter: () => void;
  /** Receives the box that scrolls a zoomed page. */
  readonly scrollRef: (element: HTMLElement | null) => void;
}

/** Where this person is in the file. The presenter moves everyone; a student follows until they turn, zoom or scroll away. */
export function useDocumentPlace(document: StageDocument, mine: boolean, pageCount: number): DocumentPlace {
  const client = useSpaceClient();
  const { documentId, page: presenterPage, zoom: presenterZoom } = document;
  const [away, setAway] = useState<AwayView>(null);
  const shown = shownView({ page: presenterPage, zoom: presenterZoom }, mine ? null : away);

  const goAway = useCallback((change: Parameters<typeof leave>[2]) => setAway((current) => leave({ page: presenterPage, zoom: presenterZoom }, current, change)), [presenterPage, presenterZoom]);
  const turn = useCallback(
    (next: number) => {
      const page = Math.max(1, Math.min(pageCount, next));
      if (mine) void client.presenting.setPage(documentId, page);
      else goAway({ page });
    },
    [client, documentId, goAway, mine, pageCount],
  );
  const zoomTo = useCallback(
    (zoom: number) => {
      if (mine) void client.presenting.setZoom(documentId, zoom);
      else goAway({ zoom });
    },
    [client, documentId, goAway, mine],
  );

  const pan = useCallback(() => goAway({ panned: true }), [goAway]);
  const tellView = useCallback((view: PresentingView) => void client.presenting.setView(documentId, view), [client, documentId]);
  const scrollRef = usePageScroll({ page: shown.page, view: document.view ?? null, follows: !mine && shown.following, ...(mine ? presenterScroll(document, tellView) : { onMove: pan }) });
  return { ...shown, turn, zoomTo, backToPresenter: useCallback(() => setAway(null), []), scrollRef };
}

/** A Sync from before views were shared does not send them, and takes none. */
function presenterScroll(document: StageDocument, report: (view: PresentingView) => void): { readonly report?: (view: PresentingView) => void } {
  return document.view === undefined ? {} : { report };
}
