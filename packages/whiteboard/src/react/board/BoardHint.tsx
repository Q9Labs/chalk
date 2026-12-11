/** What an empty board says: who can draw, and how to start. */
export function BoardHint({ canDraw, touch, files }: { readonly canDraw: boolean; readonly touch: boolean; readonly files: boolean }) {
  if (!canDraw)
    return (
      <div className="chalk-board-hint">
        <p>Nothing here yet. When someone draws, it shows up here.</p>
      </div>
    );
  return (
    <div className="chalk-board-hint">
      <p>{files ? "An empty board. Draw, type or drop a file here." : "An empty board. Draw, type or add a sticky note."}</p>
      {touch ? (
        <p>Draw with one finger. Use two fingers to move or zoom.</p>
      ) : (
        <ul>
          <li>
            <kbd>P</kbd> Pen
          </li>
          <li>
            <kbd>T</kbd> Text
          </li>
          <li>
            <kbd>N</kbd> Sticky note
          </li>
        </ul>
      )}
    </div>
  );
}
