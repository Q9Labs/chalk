import { createContext } from "react";

/**
 * True while the call sits in limbo: reconnecting or offline long enough for the pill to show, or lost. Sheets close under
 * it, since what they act on waits for the call, and a sheet that was open comes back where it was when the call returns.
 */
export const CallLimboContext = createContext(false);
