import { afterEach, expect, it } from "vitest";
import { ManualClock } from "../../tests/helpers/manual-clock";
import type { SyncSocket } from "../sync/types";
import type { ChalkWhiteboardV1Event } from "./types";
import { ChalkWhiteboardV1Client } from "./v1-client";

const SCENE = "22222222-2222-4222-8222-222222222222";
const flush = () => new Promise((resolve) => setImmediate(resolve));
const wire = (id: string, version = 1) => ({ id, type: "rectangle", version, version_nonce: 1, index: `a-${id}`, is_deleted: false, payload: {} });
const drawn = (id: string, version = 1) => ({ id, type: "rectangle", version, versionNonce: 1, index: `a-${id}`, isDeleted: false, payload: {} });

const clients: ChalkWhiteboardV1Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.stopSceneSubscription()));
});

/** A live board at revision 4 holding one element, on a socket the test plays Sync on. */
async function liveBoard() {
  const sent: { type: string; request_id?: string; operation_id?: string }[] = [];
  const sockets: SyncSocket[] = [];
  const clock = new ManualClock();
  const client = new ChalkWhiteboardV1Client({
    url: "wss://sync.test/v1/whiteboard",
    token: async () => "token",
    webSocket: {
      connect: () => sockets[sockets.push({ onopen: null, onmessage: null, onclose: null, onerror: null, send: (data) => sent.push(JSON.parse(String(data))), close: () => {} }) - 1]!,
    },
    files: { getDownloadUrl: async () => ({ downloadUrl: "https://files.test/download", expiresAt: "2100-01-01T00:00:00.000Z" }) },
    clock,
    reconnectDelayMs: 0,
    watchdog: false,
  });
  clients.push(client);
  const requests = () => sent.filter((frame) => frame.type === "request_snapshot");
  const receive = async (...frames: readonly object[]) => {
    for (const frame of frames) sockets.at(-1)!.onmessage?.({ data: JSON.stringify(frame) });
    await flush();
  };
  const update = (revision: number, id: string, version = 1) => ({ type: "update", operation_id: `operation-${revision}-0001`, scene_id: SCENE, revision: String(revision), elements: [wire(id, version)] });
  const answerSnapshot = (revision: number, elements: readonly object[]) => receive({ type: "snapshot_page", request_id: requests().at(-1)!.request_id, scene_id: SCENE, revision: String(revision), page: 0, page_count: 1, elements, app_state: null });
  const connect = async () => {
    sockets.at(-1)!.onopen?.({});
    await flush();
    await receive({ type: "welcome", protocol: "whiteboard-v1", participant_id: "11111111-1111-4111-8111-111111111111", participant_generation: 1, capabilities: ["drawWhiteboard"], participant_capabilities: ["drawWhiteboard"], scene_id: SCENE, revision: "4", can_draw: true, presenting: true, presenter_id: null });
  };
  /** What a Board that subscribes now ends up showing. */
  const watch = () => {
    const events: ChalkWhiteboardV1Event[] = [];
    const elements = new Map<string, number>();
    const unsubscribe = client.subscribe((event) => {
      events.push(event);
      if (event.type === "snapshot") elements.clear();
      if (event.type === "snapshot" || event.type === "update") for (const element of event.elements) if (element.version >= (elements.get(element.id) ?? 0)) elements.set(element.id, element.version);
    });
    return { events, unsubscribe, shows: () => [...elements].map(([id, version]) => `${id}@${version}`).sort() };
  };
  const board = watch();
  void client.startSceneSubscription().catch(() => undefined);
  await flush();
  await connect();
  await answerSnapshot(4, [wire("first")]);
  expect(board.shows()).toEqual(["first@1"]);
  expect(requests()).toHaveLength(1);
  return { client, clock, sockets, sent, requests, receive, update, answerSnapshot, connect, board, watch };
}

it("gives a second subscriber the current board without asking Sync for it", async () => {
  const { requests, receive, update, watch, board } = await liveBoard();
  await receive(update(5, "second"), update(6, "first", 2));

  const late = watch();
  expect(late.events.map((event) => event.type)).toEqual(["snapshot"]);
  expect(late.shows()).toEqual(["first@2", "second@1"]);
  await receive(update(7, "third"));
  expect(late.shows()).toEqual(board.shows());
  expect(requests()).toHaveLength(1);
});

it("shows every subscriber a change this client made, because Sync does not send it back", async () => {
  const { client, requests, receive, sent, board, watch, update } = await liveBoard();
  const saved = client.submitUpdate({ sceneId: SCENE, syncAll: false, elements: [drawn("mine")] });
  await flush();
  const { operation_id } = sent.find((frame) => frame.type === "submit_update")!;
  // Someone else drew first, and the receipt overtakes their update.
  await receive({ type: "commit", operation_id, outcome: "committed", scene_id: SCENE, revision: "6" });
  await saved;
  expect(board.shows()).toEqual(["first@1"]);
  await receive(update(5, "theirs"));
  expect(board.events.flatMap((event) => (event.type === "update" ? [event.revision] : []))).toEqual(["5", "6"]);
  await receive(update(7, "later"));
  expect(board.shows()).toEqual(["first@1", "later@1", "mine@1", "theirs@1"]);
  expect(watch().shows()).toEqual(board.shows());
  expect(requests()).toHaveLength(1);
});

it("repairs the board with one snapshot when an update never arrived", async () => {
  const { requests, receive, update, answerSnapshot, board, watch } = await liveBoard();
  await receive(update(6, "after-the-gap"));
  expect(requests()).toHaveLength(2);
  expect(watch().events).toEqual([]);
  await answerSnapshot(6, [wire("first"), wire("missed"), wire("after-the-gap")]);
  expect(board.shows()).toEqual(["after-the-gap@1", "first@1", "missed@1"]);
  await receive(update(7, "next"));
  expect(requests()).toHaveLength(2);
});

it("notices a missed update when only the presenter changes afterwards", async () => {
  const { requests, receive } = await liveBoard();
  await receive({ type: "presentation_updated", scene_id: SCENE, revision: "5", presenting: true, presenter_id: null });
  expect(requests()).toHaveLength(1);
  await receive({ type: "presentation_updated", scene_id: SCENE, revision: "7", presenting: false, presenter_id: null });
  expect(requests()).toHaveLength(2);
});

it("ends with the same board when updates are repeated or arrive out of order", async () => {
  const { requests, receive, update, answerSnapshot, board, watch } = await liveBoard();
  await receive(update(5, "second"), update(5, "second"));
  expect(requests()).toHaveLength(1);
  await receive(update(7, "first", 3), update(6, "first", 2));
  await answerSnapshot(7, [wire("first", 3), wire("second")]);
  expect(board.shows()).toEqual(["first@3", "second@1"]);
  expect(watch().shows()).toEqual(board.shows());
  expect(requests()).toHaveLength(2);
});

it("asks again when Sync could not answer a repair", async () => {
  const { requests, receive, update, answerSnapshot, clock, watch } = await liveBoard();
  await receive(update(6, "after-the-gap"));
  await receive({ type: "operation_error", correlation_id: requests().at(-1)!.request_id, operation: "request_snapshot", code: "unavailable", recoverable: true, message: "Try again." });
  // A Board that subscribes while the repair waits must not turn it into a request per render.
  for (let render = 0; render < 5; render += 1) watch().unsubscribe();
  expect(requests()).toHaveLength(2);
  clock.advance(5_000);
  await flush();
  expect(requests()).toHaveLength(3);
  await answerSnapshot(6, [wire("first"), wire("after-the-gap")]);
  expect(watch().shows()).toEqual(["after-the-gap@1", "first@1"]);
});

it("takes one new snapshot after a dropped connection", async () => {
  const { requests, sockets, clock, connect, answerSnapshot, watch } = await liveBoard();
  sockets[0]!.onclose?.({ code: 1006, reason: "" });
  clock.advance(5_000);
  await flush();
  await connect();
  expect(watch().events).toEqual([]);
  expect(requests()).toHaveLength(2);
  await answerSnapshot(9, [wire("first"), wire("drawn-while-away")]);
  expect(watch().shows()).toEqual(["drawn-while-away@1", "first@1"]);
});
