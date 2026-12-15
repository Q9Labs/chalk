import type { BoardSurface, CallTheme, PenColor } from "./board-model";

/** One rendered page of a file, as the file service describes it. */
export type BoardFilePage = { readonly page: number; readonly width: number; readonly height: number; readonly thumbnailUrl?: string };

/** A file the service has taken in: its pages, and a way to fetch one page's image once it is rendered. */
export type BoardFileSource = {
  readonly fileName: string;
  readonly pageCount: number;
  readonly pages: readonly BoardFilePage[];
  readonly load: (page: number, signal: AbortSignal) => Promise<Blob>;
};

/** What the host gives back for a chosen file: its pages, or a refusal with a reason the person can act on, such as an unsupported type, which the Board shows as it is. */
export type BoardFilePrepared = BoardFileSource | { readonly refusal: string };

/** Puts files on the Board as pages: the host turns a chosen file into pages, and the Board places the ones the person picks. */
export type BoardFileImport = {
  /** The file input's accept list. */
  readonly accept: string;
  readonly prepare: (file: File, signal: AbortSignal) => Promise<BoardFilePrepared>;
};

/** Marks an element as a placed file page, so the Board can find and remove the pages later. */
export type BoardPageData = { readonly chalkPage: { readonly fileName: string; readonly page: number } };

export function isBoardPage(element: { readonly customData?: Record<string, unknown> | null }): boolean {
  const data = element.customData?.chalkPage;
  return typeof data === "object" && data !== null;
}

/** How far adding a file has got, for the Board's busy chip; total is null while the file is still being prepared. */
export type BoardFileProgress = { readonly fileName: string; readonly done: number; readonly total: number | null };

/** The person's pen, which turns red when its Ink would vanish on white pages. */
export type BoardPen = { readonly color: PenColor; readonly surface: BoardSurface; readonly theme: CallTheme; readonly setColor: (color: PenColor) => void };
