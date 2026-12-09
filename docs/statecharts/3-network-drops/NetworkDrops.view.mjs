// Statechart view for NetworkDrops.tla: what a student sees when their
// connection drops in the middle of a call.

export const title = "A student's connection drops during a call";

const mute = (v) => (v.debt === "owed" ? ", your mute not yet sent" : "");

export const state = (v) => {
  switch (v.screen) {
    case "live":
      return `In the call${mute(v)}`;
    case "reconnecting":
      // Once the seat is gone the media session and the owed mute no longer matter: the call is over either way.
      if (v.seat === "gone") return "Reconnecting, seat given up";
      return v.session === "gone" ? `Reconnecting, media session closed${mute(v)}` : `Reconnecting${mute(v)}`;
    case "frozen":
      return v.seat === "held" ? "Device asleep, seat still held" : "Device asleep, seat given up";
    case "lost":
      return v.seat === "held" ? "Connection lost, seat still held" : "Connection lost, seat given up";
    case "left":
      return v.pressedLeave ? "You left (you pressed Leave)" : "You left (you did not press Leave)";
    case "timedOut":
      return "Disconnected (your seat timed out)";
    default:
      return v.screen;
  }
};

const groups = {
  live: "In the call",
  reconnecting: "Reconnecting",
  frozen: "Away",
  lost: "Away",
  left: "Out of the call",
  timedOut: "Out of the call",
};

export const group = (v) => groups[v.screen];

export const colors = { "In the call": "teal", Reconnecting: "yellow", Away: "tan", "Out of the call": "orange" };

const labels = {
  ConnectionDrops: "the connection drops",
  RecoveryGivesUp: "125 seconds pass without a connection",
  ConnectionReturns: "the connection comes back",
  ReturnsToGoneSeat: "the connection comes back after the server gave your seat up",
  PageFreezes: "the device goes to sleep",
  SeatExpires: "2 minutes pass and the server gives up your seat",
  SessionCloses: "20 seconds pass and the SFU closes the media session",
  FreshSession: "a fresh media session opens on your seat",
  PageWakes: "the device wakes up",
  PressLeave: "you press Leave",
  PressMicOff: "you turn your microphone off",
  PayMuteDebt: "the page tells the call your microphone is off",
  Done: null,
};

export const step = (action) => (action in labels ? labels[action] : action);
