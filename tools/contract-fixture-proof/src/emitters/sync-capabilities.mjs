// @ts-check

export const capabilityNamespace = [
  "publishAudio",
  "publishVideo",
  "publishScreen",
  "subscribe",
  "raiseHand",
  "renameSelf",
  "sendChat",
  "sendReaction",
  "drawWhiteboard",
  "manageWhiteboard",
  "manageAdmission",
  "assignRoles",
  "muteOthers",
  "stopVideoOthers",
  "stopScreenOthers",
  "requestMediaOthers",
  "removeParticipant",
  "manageRecording",
  "startEpisode",
  "extendEpisode",
  "endEpisode",
  "manageMembers",
  "clearSpaceContent",
  "focus.view",
  "focus.manage",
  "focus.exempt",
];

/**
 * @param {unknown[]} capabilities
 * @param {unknown[]} reserved
 */
export function validateCapabilities(capabilities, reserved) {
  if (JSON.stringify(capabilities) !== JSON.stringify(capabilityNamespace)) {
    throw new Error("Invalid sync v1 contract: capability namespace must be the closed contract set");
  }
  // A reserved capability stays valid in a stored role, but nothing checks it.
  if (reserved.some((capability) => !capabilities.includes(capability))) {
    throw new Error("Invalid sync v1 contract: reserved capabilities must be in the capability namespace");
  }
}
