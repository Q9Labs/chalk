// Run inside a guest's page (Driver's own test of 30 Dec, never committed).
export { boardOpen } from "../web-proof/board.mjs";

export async function boardText([text, line]) {
  const board = window.proofBoard;
  const fontSize = 48;
  // token-ratchet-ignore: Excalidraw wire color
  const payload = { x: 80, y: 80 + line * 90, width: text.length * fontSize * 0.55, height: fontSize * 1.25, angle: 0, strokeColor: "#1f7ad6", backgroundColor: "transparent", fillStyle: "solid", strokeWidth: 2, strokeStyle: "solid", roughness: 1, opacity: 100, groupIds: [], frameId: null, boundElements: null, roundness: null, seed: 7 + line, updated: Date.now(), link: null, locked: false, text, originalText: text, fontSize, fontFamily: 5, textAlign: "left", verticalAlign: "top", containerId: null, autoResize: true, lineHeight: 1.25 };
  await window.proofClient.whiteboard.transport().submitUpdate({ sceneId: board.sceneId, syncAll: false, elements: [{ id: crypto.randomUUID(), type: "text", version: 1, versionNonce: 7 + line, index: `a${line}`, isDeleted: false, payload }] });
}

export async function sayInChat(text) {
  await window.proofClient.chat.send({ text });
}
