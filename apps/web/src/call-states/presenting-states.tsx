import { BesideScreenShareState, PreparingState, PresenterState, PresenterZoomedState, ViewerBrowsingState, ViewerFollowingState } from "./presenting";
import { Live } from "./live";
import { BoardFileState } from "./board-file";
import { PEOPLE, liveSnapshot } from "./fixtures";
import type { Action, CallState } from "./states";

const nora = PEOPLE[0]!;
const openChat: Action = { click: "Chat" };

export const PRESENTING_STATES: readonly CallState[] = [
  { id: "board-file", title: "Board: a file with ink on page 3", render: () => <BoardFileState /> },
  { id: "board-file-pages", title: "Board: a file with the page grid open", actions: [{ click: "Page 3 of 12, show all pages" }, { wait: 400 }], render: () => <BoardFileState /> },
  { id: "board-file-page-4", title: "Board: page 4 keeps its own (empty) ink", actions: [{ click: "Next page" }, { wait: 400 }], render: () => <BoardFileState /> },
  { id: "board-file-viewer", title: "Board: a student following the tutor's file", render: () => <BoardFileState presenter="nora" /> },
  { id: "board-file-viewer-away", title: "Board: a student browsing away from the tutor", actions: [{ click: "Next page" }, { wait: 300 }], render: () => <BoardFileState presenter="nora" /> },
  { id: "board-file-viewer-follows-zoom", title: "Board: the tutor zooms in and the student's Board follows", render: () => <BoardFileState presenter="nora" zoom={100} zoomTo={175} /> },
  { id: "board-file-viewer-panned", title: "Board: a student pans a zoomed page and gets Back to the tutor", render: () => <BoardFileState presenter="nora" zoom={175} /> },
  { id: "presenting-share-menu", title: "Presenting: Share menu with Present a file", actions: [{ click: "Share options" }, { wait: 400 }], render: () => <Live snapshot={liveSnapshot({ others: [nora] })} /> },
  { id: "presenting-presenter", title: "Presenting: presenter view", render: () => <PresenterState /> },
  { id: "presenting-presenter-thumbnails", title: "Presenting: presenter with thumbnails", actions: [{ click: "Show pages" }, { wait: 300 }], render: () => <PresenterState /> },
  { id: "presenting-presenter-more", title: "Presenting: presenter More menu", actions: [{ click: "More document options" }, { wait: 300 }], render: () => <PresenterState /> },
  { id: "presenting-presenter-zoomed", title: "Presenting: presenter zoomed", render: () => <PresenterZoomedState /> },
  { id: "presenting-presenter-chat", title: "Presenting: presenter with chat", actions: [openChat, { wait: 400 }], render: () => <PresenterState /> },
  { id: "presenting-viewer-following", title: "Presenting: viewer following", render: () => <ViewerFollowingState /> },
  { id: "presenting-viewer-browsing", title: "Presenting: viewer browsing ahead", actions: [{ click: "Next page" }, { click: "Next page" }], render: () => <ViewerBrowsingState /> },
  { id: "presenting-viewer-thumbnails", title: "Presenting: viewer with thumbnails", actions: [{ click: "Show pages" }, { wait: 300 }], render: () => <ViewerFollowingState /> },
  { id: "presenting-viewer-chat", title: "Presenting: viewer with chat", actions: [openChat, { wait: 400 }], render: () => <ViewerFollowingState /> },
  { id: "presenting-preparing", title: "Presenting: preparing", render: () => <PreparingState /> },
  { id: "presenting-beside-screenshare", title: "Presenting: document beside a screen share", render: () => <BesideScreenShareState /> },
];
