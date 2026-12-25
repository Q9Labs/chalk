import { useCallback, useLayoutEffect, useRef } from "react";
import type { StageItem } from "./stage-items";

export interface TileHandlers {
  readonly onClick: () => void;
  readonly onDoubleClick: () => void;
  readonly onFollow: () => void;
}

export interface TileCommands {
  readonly click: (item: StageItem) => void;
  readonly doubleClick?: (item: StageItem) => void;
  readonly follow?: (id: string) => void;
}

/**
 * Each item's handlers, the same ones for as long as it is on the stage. They look up the item and the commands when they
 * run, so neither a new command nor another person's change renders a tile.
 */
export function useTileHandlers(items: readonly StageItem[], commands: TileCommands): (id: string) => TileHandlers {
  const latest = useRef({ items, commands });
  const handlers = useRef(new Map<string, TileHandlers>());
  useLayoutEffect(() => {
    latest.current = { items, commands };
  });
  useLayoutEffect(() => {
    const present = new Set(items.map((item) => item.id));
    for (const id of handlers.current.keys()) if (!present.has(id)) handlers.current.delete(id);
  }, [items]);
  return useCallback((id) => {
    let own = handlers.current.get(id);
    if (!own) {
      const run = (command: ((item: StageItem) => void) | undefined) => {
        const item = latest.current.items.find((candidate) => candidate.id === id);
        if (item) command?.(item);
      };
      own = {
        onClick: () => run(latest.current.commands.click),
        onDoubleClick: () => run(latest.current.commands.doubleClick),
        onFollow: () => latest.current.commands.follow?.(id),
      };
      handlers.current.set(id, own);
    }
    return own;
  }, []);
}
