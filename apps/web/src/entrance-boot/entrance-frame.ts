/**
 * The entrance is drawn by script, so on a slow phone the page would stay empty until the app has booted. The entrance
 * frame is that first screen as HTML in the page: the real `SpacePage`, rendered when the site is built
 * (`scripts/entrance-boot.ts`), and put on screen by `draw-frame.ts` before the app loads. The app takes over from it in
 * the same paint, together with whatever the visitor typed meanwhile.
 */
export const ENTRANCE_FRAME_ID = "chalk-entrance-frame";
/** The templates: one column, and two columns from 1024px. `PreJoinStep` draws the same two. */
export const ENTRANCE_TEMPLATE_IDS = { stacked: "chalk-entrance-stacked", wide: "chalk-entrance-wide" } as const;
export const ENTRANCE_STACKED_QUERY = "(max-width: 1023px)";
/** Set on the frame once the visitor taps or types in the name field. */
export const ENTRANCE_TOUCHED = "data-touched";
const NAME_FIELD_ID = "join-display-name";

export const nameFieldIn = (root: Pick<Document, "querySelector">): HTMLInputElement | null => root.querySelector<HTMLInputElement>(`#${NAME_FIELD_ID}`);

export type FrameName = { readonly name: string; readonly focused: boolean; readonly selection: readonly [number, number] };

/** What the visitor did with the frame's name field, or undefined while they left it alone. */
export function readFrameName(): FrameName | undefined {
  const frame = globalThis.document?.getElementById(ENTRANCE_FRAME_ID);
  const field = frame?.hasAttribute(ENTRANCE_TOUCHED) ? nameFieldIn(frame) : null;
  if (!field) return undefined;
  return { name: field.value, focused: document.activeElement === field, selection: [field.selectionStart ?? field.value.length, field.selectionEnd ?? field.value.length] };
}

export function removeEntranceFrame(): void {
  globalThis.document?.getElementById(ENTRANCE_FRAME_ID)?.remove();
}
