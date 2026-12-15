import { useState } from "react";
import { ChalkPopover } from "./controls";
import { BoardIcon } from "./BoardIcon";
import { TRAY_COLUMNS, TRAY_TOOLS, toolEntry } from "./board-tools";
import type { BoardTool } from "./board-model";

/** The phone's tool button: the current tool, and a tray with every tool and its name behind it, and Add a file last, so the narrow island never grows into the zoom controls. */
export function ToolTray({ tool, onTool, onAddFile, addingFile }: { readonly tool: BoardTool; readonly onTool: (tool: BoardTool) => void } & { readonly onAddFile?: () => void; readonly addingFile?: boolean }) {
  const [open, setOpen] = useState(false);
  const current = toolEntry(tool);
  return (
    <ChalkPopover
      label="Tools"
      side="top"
      open={open}
      onOpenChange={setOpen}
      className="chalk-board-tray"
      trigger={
        <button type="button" className="chalk-board-tool" data-current aria-label={`Tools: ${current.label}`}>
          <BoardIcon name={current.glyph} />
          <span className="chalk-board-tool-notch" aria-hidden="true" />
        </button>
      }
    >
      <div className="chalk-board-tray-grid" style={{ gridTemplateColumns: `repeat(${TRAY_COLUMNS}, 1fr)` }}>
        {TRAY_TOOLS.map((entry) => (
          <button
            key={entry.tool}
            type="button"
            className="chalk-board-tray-tool"
            aria-pressed={tool === entry.tool}
            onClick={() => {
              onTool(entry.tool);
              setOpen(false);
            }}
          >
            <BoardIcon name={entry.glyph} />
            {entry.label}
          </button>
        ))}
        {onAddFile ? (
          <button
            type="button"
            className="chalk-board-tray-tool"
            disabled={addingFile}
            onClick={() => {
              setOpen(false);
              onAddFile();
            }}
          >
            <BoardIcon name="addFile" />
            Add a file
          </button>
        ) : null}
      </div>
    </ChalkPopover>
  );
}
