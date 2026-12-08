// @ts-check

import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

/** @typedef {Record<string, any>} WhiteboardContract */

export function whiteboardContractPath() {
  return resolve(process.env.CODEGEN_WHITEBOARD_CONTRACT_PATH ?? resolve(repositoryRoot, "contract/schema/whiteboard-v1.json"));
}

export async function loadWhiteboardContract(inputPath = whiteboardContractPath()) {
  const contract = /** @type {WhiteboardContract} */ (JSON.parse(await readFile(inputPath, "utf8")));
  validateWhiteboardContract(contract);
  return contract;
}

/** @param {WhiteboardContract} contract */
function validateWhiteboardContract(contract) {
  if (contract.$schema !== "chalk.whiteboard.v1" || contract.version !== 1) {
    throw new Error("Invalid whiteboard contract: expected chalk.whiteboard.v1 version 1");
  }
  if (contract.protocol?.name !== "whiteboard-v1" || contract.protocol?.route !== "/v1/whiteboard" || contract.protocol?.transport !== "websocket-json-text") {
    throw new Error("Invalid whiteboard contract: protocol must define whiteboard-v1 at /v1/whiteboard over JSON text WebSockets");
  }
  if (contract.extensions?.presentation?.name !== "presentation_v1") {
    throw new Error("Invalid whiteboard contract: presentation_v1 extension is required");
  }
  requireExactStrings(contract.extensions.presentation.exactFields, ["name"], "extensions.presentation.exactFields");
  requireExactStrings(contract.extensions.presentation.presenterExactFields, ["name", "presenter"], "extensions.presentation.presenterExactFields");
  if (contract.extensions?.view?.name !== "view_v1") {
    throw new Error("Invalid whiteboard contract: view_v1 extension is required");
  }
  requireExactStrings(contract.extensions.view.exactFields, ["name"], "extensions.view.exactFields");
  requireExactStrings(contract.extensions.view.extendedExactFields, ["name", "origins"], "extensions.view.extendedExactFields");
  if (contract.extensions?.drawPolicy?.name !== "draw_policy_v1") {
    throw new Error("Invalid whiteboard contract: draw_policy_v1 extension is required");
  }
  requireExactStrings(contract.extensions.drawPolicy.exactFields, ["name"], "extensions.drawPolicy.exactFields");
  requireExactStrings(contract.drawPolicies, ["everyone", "hosts", "picked"], "drawPolicies");
  requireExactStrings(contract.frames?.setDrawPolicy?.exactFields, ["type", "operation_id", "policy"], "frames.setDrawPolicy.exactFields");
  requireExactStrings(contract.frames?.drawAccess?.exactFields, ["type", "policy", "can_draw", "capabilities", "grants"], "frames.drawAccess.exactFields");
  requireExactStrings(contract.frames?.drawAccess?.grantExactFields, ["participant_id", "can_draw"], "frames.drawAccess.grantExactFields");
  requireExactStrings(contract.extensions.view.ownerExactFields, ["name", "origins", "owner"], "extensions.view.ownerExactFields");
  requireExactStrings(contract.frames.view.inputFields, ["input_id", "move"], "frames.view.inputFields");
  requireExactStrings(contract.frames.view.ownerFields, ["owner_id", "owner_sequence"], "frames.view.ownerFields");
  if (contract.frames.welcome.ownerField !== "view_owner_id") throw new Error("Invalid view owner welcome field");
  if (contract.frames?.view?.epochField !== "origin_epoch" || !Number.isSafeInteger(contract.frames.view.maxCoordinate) || contract.frames.view.maxCoordinate <= 0 || !Number.isSafeInteger(contract.frames.view.maxExtent) || contract.frames.view.maxExtent <= 0)
    throw new Error("Invalid whiteboard contract: views require an epoch field and bounded coordinates");
  requireExactStrings(contract.frames?.view?.originFields, ["origin_participant_id", "origin_sequence"], "frames.view.originFields");
  requireExactStrings(contract.frames?.view?.clientExactFields, ["type", "x", "y", "width", "height", "bring"], "frames.view.clientExactFields");
  requireExactStrings(contract.frames?.view?.serverExactFields, ["type", "participant_id", "display_name", "x", "y", "width", "height", "bring", "occurred_at"], "frames.view.serverExactFields");
  requireExactStrings(contract.frames?.hello?.exactFields, ["type", "protocol", "token", "cursor"], "frames.hello.exactFields");
  requireExactStrings(contract.frames?.hello?.extendedExactFields, ["type", "protocol", "token", "cursor", "extensions"], "frames.hello.extendedExactFields");
  const helloOptionalFields = contract.frames?.hello?.optionalFields;
  const baggage = helloOptionalFields?.baggage;
  if (
    typeof helloOptionalFields !== "object" ||
    helloOptionalFields === null ||
    Object.keys(helloOptionalFields).join(",") !== "baggage" ||
    typeof baggage !== "object" ||
    baggage === null ||
    baggage.kind !== "string" ||
    baggage.minBytes !== 47 ||
    baggage.maxBytes !== 47 ||
    baggage.format !== "w3c-baggage-session-id" ||
    baggage.pattern !== "^session\\.id=[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"
  ) {
    throw new Error("Invalid whiteboard contract: hello baggage must be the single lowercase session.id member");
  }
  try {
    new RegExp(baggage.pattern, "u");
  } catch {
    throw new Error("Invalid whiteboard contract: hello baggage pattern must be a valid regular expression");
  }
  requireExactStrings(contract.frames?.welcome?.exactFields, ["type", "protocol", "participant_id", "participant_generation", "capabilities", "participant_capabilities", "scene_id", "revision", "can_draw"], "frames.welcome.exactFields");
  requireExactStrings(contract.frames?.welcome?.extendedExactFields, ["type", "protocol", "participant_id", "participant_generation", "capabilities", "participant_capabilities", "scene_id", "revision", "can_draw", "presenting"], "frames.welcome.extendedExactFields");

  requireExactStrings(contract.capabilities, ["drawWhiteboard", "manageWhiteboard"], "capabilities");
  requireExactStrings(contract.clientFrames, ["hello", "submit_update", "submit_update_part", "request_snapshot", "snapshot_ack", "clear", "set_draw_permission", "set_draw_policy", "set_presentation", "cursor", "view", "ping"], "clientFrames");
  requireExactStrings(contract.serverFrames, ["welcome", "snapshot_page", "update", "update_part", "commit", "cursor", "view", "permission_updated", "draw_access", "presentation_updated", "reset_required", "operation_error", "view_ack", "pong"], "serverFrames");
  requireExactStrings(contract.receiptOperations, ["submit_update", "clear", "set_draw_permission", "set_draw_policy", "set_presentation"], "receiptOperations");
  requireExactStrings(contract.receiptOutcomes, ["committed", "duplicate"], "receiptOutcomes");
  requireExactStrings(contract.resetReasons, ["scene_changed", "cursor_expired", "gap"], "resetReasons");

  for (const key of [
    "decodedInboundFrameBytes",
    "encodedOutboundFrameBytes",
    "tokenBytes",
    "operationIdMinBytes",
    "operationIdMaxBytes",
    "requestIdMinBytes",
    "requestIdMaxBytes",
    "elementIdMaxBytes",
    "elementTypeMaxBytes",
    "elementIndexMaxBytes",
    "elementPayloadEncodedBytes",
    "elementBatchMaxItems",
    "snapshotPageMaxItems",
    "snapshotPageEncodedBytes",
    "snapshotMaxPages",
    "cursorFrameBytes",
    "displayNameMaxBytes",
    "errorMessageMaxBytes",
    "jsonMaxDepth",
    "socketQueueMaxFrames",
    "socketQueueMaxBytes",
    "socketQueueMaxAgeMs",
    "cursorTtlMs",
    "cursorRatePerSecond",
    "pendingOperationMaxItems",
    "multipartUpdateMaxParts",
    "multipartUpdateMaxItems",
    "multipartUpdateMaxBytes",
    "multipartUpdateTimeoutMs",
    "sceneElementMaxItems",
    "sceneJsonMaxBytes",
    "sceneObjectMaxBytes",
    "drawAccessMaxGrants",
  ]) {
    if (!Number.isSafeInteger(contract.limits?.[key]) || contract.limits[key] <= 0) {
      throw new Error(`Invalid whiteboard contract: limits.${key} must be a positive safe integer`);
    }
  }

  if (contract.limits.operationIdMinBytes > contract.limits.operationIdMaxBytes || contract.limits.requestIdMinBytes > contract.limits.requestIdMaxBytes) {
    throw new Error("Invalid whiteboard contract: identifier minimums cannot exceed maximums");
  }
  if (contract.persistence?.fullSyncDeletesAbsentElements !== false || contract.persistence?.clearStartsNewSceneEpoch !== true || contract.persistence?.operationReceipts !== true) {
    throw new Error("Invalid whiteboard contract: merge, clear, and receipt persistence semantics are required");
  }
  validateFileTransport(contract.fileTransport);
  validateSceneFitsSnapshot(contract.limits);

  const frameEntries = Object.values(contract.frames ?? {});
  if (frameEntries.length !== 21 || frameEntries.some((entry) => typeof entry !== "object" || entry === null)) {
    throw new Error("Invalid whiteboard contract: all strict frame definitions are required");
  }
}

// A scene at its limits must still fit one snapshot, or no one could load the board. Sync fills pages in
// order and closes one at snapshotPageMaxItems elements or when the next element would not fit, so a page
// closed by bytes holds at least its usable bytes minus the largest element. The page envelope and an
// element's fields besides its payload each stay within the 1 KiB Sync reserves for the envelope.
function validateSceneFitsSnapshot(limits) {
  const reserve = 1024;
  const fullPage = limits.snapshotPageEncodedBytes - reserve - (limits.elementPayloadEncodedBytes + reserve);
  const pages = Math.floor(limits.sceneJsonMaxBytes / fullPage) + Math.floor(limits.sceneElementMaxItems / limits.snapshotPageMaxItems) + 1;
  if (pages > limits.snapshotMaxPages) {
    throw new Error(`Invalid whiteboard contract: a full scene can need ${pages} snapshot pages, more than snapshotMaxPages`);
  }
}

function validateFileTransport(files) {
  if (
    files?.download !== "participant-bound-short-lived-url" ||
    files.upload !== "scene-and-draw-authorized-create-only-short-lived-url" ||
    files.finalize !== "scene-file-id-and-digest-idempotent" ||
    !Number.isSafeInteger(files.maxUploadBytes) ||
    files.maxUploadBytes <= 0 ||
    !Array.isArray(files.uploadMimeTypes) ||
    files.uploadMimeTypes.length === 0 ||
    files.uploadMimeTypes.some((type) => !["image/png", "image/jpeg", "image/gif", "image/webp"].includes(type))
  ) {
    throw new Error("Invalid whiteboard contract: expected participant-bound downloads and scene-authorized raster image uploads");
  }
}

/** @param {unknown} actual @param {string[]} expected @param {string} field */
function requireExactStrings(actual, expected, field) {
  if (!Array.isArray(actual) || actual.length !== expected.length || actual.some((value, index) => value !== expected[index])) {
    throw new Error(`Invalid whiteboard contract: ${field} must match the frozen ordered set`);
  }
}
