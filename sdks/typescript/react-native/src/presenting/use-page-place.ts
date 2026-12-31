import { leavePresenter, shownPlace, type AwayPlace, type PresentingDocument, type PresentingView } from "@q9labsai/chalk-client";
import { useCallback, useState } from "react";
import { useSpaceClient } from "../context/space-client-context";
import { FIT, type PagePart } from "./page-geometry";

type Away = { readonly place: NonNullable<AwayPlace>; readonly view: PresentingView | null };

export type PagePlace = PagePart & {
  readonly page: number;
  readonly following: boolean;
  readonly turn: (page: number) => void;
  /** This person moved or zoomed the page themselves. */
  readonly look: (part: PagePart) => void;
  readonly backToPresenter: () => void;
};

/**
 * Where this person is in the file, by the web's rules: the presenter moves everyone, and a viewer follows until they
 * turn, zoom or move the page. The call view cannot put a file up, but an app can through the client, so its presenter
 * still turns the page for everyone.
 */
export function usePagePlace(document: PresentingDocument, mine: boolean, pageCount: number): PagePlace {
  const client = useSpaceClient();
  const { documentId, page: presenterPage, zoom: presenterZoom } = document;
  const [left, setLeft] = useState<Away | null>(null);
  const away = mine ? null : left;
  const shown = shownPlace({ page: presenterPage, zoom: presenterZoom }, away?.place ?? null);

  const leave = useCallback(
    (change: Parameters<typeof leavePresenter>[2], view: (current: Away | null) => PresentingView | null) =>
      setLeft((current) => {
        const place = leavePresenter({ page: presenterPage, zoom: presenterZoom }, current?.place ?? null, change);
        return place && { place, view: view(current) };
      }),
    [presenterPage, presenterZoom],
  );
  const presenterView = document.view ?? null;
  const turn = useCallback(
    (next: number) => {
      const page = Math.max(1, Math.min(pageCount, next));
      if (mine) void client.presenting.setPage(documentId, page);
      // The next page starts from its top, in the same column, as it does for the presenter.
      else leave({ page }, (current) => ({ x: (current ? current.view : presenterView)?.x ?? 0, y: 0 }));
    },
    [client, documentId, leave, mine, pageCount, presenterView],
  );
  const look = useCallback((part: PagePart) => leave({ zoom: part.zoom, panned: part.zoom !== FIT }, () => part.view), [leave]);
  return { ...shown, view: away ? away.view : presenterView, turn, look, backToPresenter: useCallback(() => setLeft(null), []) };
}
