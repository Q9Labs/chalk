import { useState, type CSSProperties } from "react";

/** Where the person clicked, as a share of the ink layer's width and height. */
export interface TextSpot {
  readonly x: number;
  readonly y: number;
}

/**
 * The box for a text mark. It opens beside the click, over an ink layer that lets clicks through to the share, so it
 * takes its own clicks and keeps them from the layer, the tile and the stage behind it.
 */
export function AnnotationTextForm({ spot, onClose, onApply }: { readonly spot: TextSpot; readonly onClose: () => void; readonly onApply: (text: string, note: boolean) => void }) {
  const [text, setText] = useState("");
  const [note, setNote] = useState(false);
  const tooLong = new TextEncoder().encode(text.trim()).length > 512;
  const at = { "--chalk-ann-at-x": `${spot.x * 100}%`, "--chalk-ann-at-y": `${spot.y * 100}%` } as CSSProperties;
  return (
    <form
      className="chalk-ann-text"
      data-part="annotation-text-form"
      aria-label="Add text"
      style={at}
      onPointerDown={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onSubmit={(event) => {
        event.preventDefault();
        if (text.trim() && !tooLong) onApply(text.trim(), note);
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <input autoFocus className="chalk-ann-input" aria-label="Annotation text" placeholder="Type your text" autoComplete="off" value={text} maxLength={512} onChange={(event) => setText(event.target.value)} />
      {tooLong ? (
        <span role="status" className="chalk-ann-text-error">
          This text is too long for a mark.
        </span>
      ) : null}
      <div className="chalk-ann-text-row">
        <label className="chalk-ann-check">
          <input type="checkbox" checked={note} onChange={(event) => setNote(event.target.checked)} /> Note background
        </label>
        <button type="button" className="chalk-ann-pill" onClick={onClose}>
          Cancel
        </button>
        <button type="submit" className="chalk-ann-pill" data-tone="solid" disabled={!text.trim() || tooLong}>
          Add text
        </button>
      </div>
    </form>
  );
}
