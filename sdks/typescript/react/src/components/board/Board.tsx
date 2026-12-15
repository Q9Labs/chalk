import { useContext, useMemo } from "react";
import { useWhoCanDraw } from "./board-draw-policy";
import { ChalkWhiteboardViewBounds } from "@q9labsai/chalk-client";
import { Board as SharedBoard, BoardToastContext, type BoardProps as SharedBoardProps } from "@q9labsai/chalk-whiteboard/react";
import { useCan, useConnection, useParticipants, usePresenting, useSelf, useSpaceClient, useWhiteboard } from "../../bindings/hooks";
import { presentableAccept } from "../stage/presenting-files";
import { Avatar } from "../atomic/Avatar";

export type BoardProps = Omit<SharedBoardProps, "isHost" | "connectionStatus" | "sceneId" | "sceneStatus" | "ownParticipantId" | "viewBounds" | "renderCursorAvatar" | "onExport" | "participantIds" | "whoCanDraw" | "importFile">;

const cursorAvatar = (name: string) => <Avatar name={name} size="xs" animated={false} className="chalk-board-cursor-avatar" />;

export function Board(props: BoardProps) {
  const isHost = useCan("manageWhiteboard");
  const connection = useConnection();
  const { engine: boardSession, uploadsAvailable } = useWhiteboard();
  const self = useSelf();
  const { roster } = useParticipants();
  const participantIds = useMemo(() => roster.map((person) => person.participantId), [roster]);
  const whoCanDraw = useWhoCanDraw(useContext(BoardToastContext));
  const client = useSpaceClient();
  const { formats } = usePresenting();
  // Add a file is offered to people who may present; when the board can hold images, the pages go on the canvas itself.
  const canAddFile = props.onAddFile !== undefined;
  // The import code loads only when someone picks a file, so it stays out of the Board's first load.
  const importFile = useMemo(
    () => (canAddFile && uploadsAvailable ? { accept: presentableAccept(formats), prepare: async (file: File, signal: AbortSignal) => (await import("./board-file-source")).presentingBoardFileImport(client, formats).prepare(file, signal) } : undefined),
    [canAddFile, client, formats, uploadsAvailable],
  );
  return (
    <SharedBoard
      {...props}
      participantIds={participantIds}
      whoCanDraw={whoCanDraw}
      importFile={importFile}
      isHost={isHost}
      connectionStatus={connection.status}
      sceneId={boardSession.sceneId}
      sceneStatus={boardSession.status}
      ownParticipantId={self.participantId}
      viewBounds={ChalkWhiteboardViewBounds}
      renderCursorAvatar={cursorAvatar}
    />
  );
}
