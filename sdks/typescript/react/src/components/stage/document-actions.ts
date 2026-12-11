import { createContext, useContext } from "react";

export interface DocumentActions {
  /** Opens the file picker; the chosen file replaces this person's own file on the Board. Absent when they can't present. */
  readonly presentAnother?: () => void;
}

export const DocumentActionsContext = createContext<DocumentActions>({});

export function useDocumentActions(): DocumentActions {
  return useContext(DocumentActionsContext);
}
