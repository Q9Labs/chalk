/** What leads the stage besides people: a shared screen, the blank board, or a file on the Board. */
export type SharedContent = { readonly kind: "screen"; readonly sharerId: string } | { readonly kind: "board" } | { readonly kind: "file"; readonly documentId: string };

export type SharedLead = { readonly file: string | null; readonly sharer: string | null; readonly newest: "file" | "screen" };

export const noSharedLead: SharedLead = { file: null, sharer: null, newest: "file" };

/** Remembers which came last, the file or the screen. Both at once, as for someone who joins late, counts as the file. */
export function nextSharedLead(previous: SharedLead, file: string | null, sharer: string | null): SharedLead {
  if (file === previous.file && sharer === previous.sharer) return previous;
  const newest = file !== null && file !== previous.file ? "file" : sharer !== null && sharer !== previous.sharer ? "screen" : previous.newest;
  return { file, sharer, newest };
}

/** A file takes the blank board's place until it is removed, and the newer of a file and a shared screen shows, as on the web. */
export function sharedContent({ file, sharer, newest }: SharedLead, boardVisible: boolean): SharedContent | null {
  if (file !== null && (newest === "file" || sharer === null)) return { kind: "file", documentId: file };
  if (file === null && boardVisible) return { kind: "board" };
  return sharer !== null ? { kind: "screen", sharerId: sharer } : null;
}
