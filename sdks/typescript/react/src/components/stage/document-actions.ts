import { createContext, useContext } from "react";

export interface DocumentActions {
  /** Opens the file picker; the chosen file replaces this person's own file on the Board. Absent when they can't present. */
  readonly presentAnother?: () => void;
}

/** People who can't present get no file picker on someone else's file. */
export const NO_DOCUMENT_ACTIONS: DocumentActions = {};

export const DocumentActionsContext = createContext<DocumentActions>({});

export function useDocumentActions(): DocumentActions {
  return useContext(DocumentActionsContext);
}
