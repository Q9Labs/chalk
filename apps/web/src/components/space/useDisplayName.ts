import { useLayoutEffect, useRef, useState } from "react";
import { nameFieldIn, readFrameName, removeEntranceFrame } from "../../entrance-boot/entrance-frame";

/** The name to join as. It starts as the name of the call being resumed, what the visitor typed before the app loaded, or the saved one. */
export function useDisplayName(saved: string, resumed: string | undefined) {
  const [early] = useState(readFrameName);
  const [displayName, setDisplayName] = useState(resumed ?? early?.name ?? saved);
  const edited = useRef(early !== undefined);
  // The app draws over the entrance frame in this same paint. What the visitor typed there, and where the cursor is, carry on in the real field.
  useLayoutEffect(() => {
    const typed = readFrameName();
    removeEntranceFrame();
    if (!typed) return;
    edited.current = true;
    setDisplayName(typed.name);
    const field = typed.focused ? nameFieldIn(document) : null;
    field?.focus({ preventScroll: true });
    field?.setSelectionRange(...typed.selection);
  }, []);
  return { displayName, setDisplayName, edited, typedEarly: early !== undefined };
}
