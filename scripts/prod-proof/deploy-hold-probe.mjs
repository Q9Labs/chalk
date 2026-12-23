// The fine probes of the held calls (deploy-hold.mjs): what each guest's browser received every 100 ms, how long whiteboard strokes and
// chat messages take to reach the other guests, and whether somebody can still join. deploy-hold-probe-criteria.mjs turns the samples
// into seconds lost.
import { boardOpen } from "../web-proof/board.mjs";
import { launchGuests } from "./media.mjs";
import { createEpisode, createSpace } from "./proofs.mjs";

const strokeIntervalMs = 1_000;
const messageIntervalMs = 2_000;
const joinIntervalMs = 3_000;
const joinsPerClass = 20;
const originIntervalMs = 250;

/** Runs in the page: records Sync state, the people in the call and every remote track's receive counters, ten times a second. */
function startSampler() {
  const samples = [];
  window.proofHoldSamples = samples;
  const read = async () => {
    const t = Date.now();
    const snapshot = window.proofClient.getSnapshot();
    const received = new Map();
    for (const connection of window.proofConnections) {
      if (connection.connectionState === "closed") continue;
      const rows = await connection.getStats().catch(() => new Map());
      for (const row of rows.values()) {
        if (row.type === "inbound-rtp") received.set(row.trackIdentifier, row.kind === "audio" ? [row.packetsReceived, row.concealedSamples, row.totalSamplesReceived] : [row.packetsReceived, row.framesDecoded]);
      }
    }
    samples.push({
      t,
      status: snapshot.connection.status,
      syncHealth: snapshot.connection.syncHealth ?? "healthy",
      people: snapshot.participants.roster.map((person) => person.participantId ?? person.id),
      remotes: snapshot.media.remote.map((entry) => ({ participantId: entry.participantId, source: entry.source, counters: received.get(entry.track.id) ?? null })),
    });
  };
  const loop = () => read().finally(() => setTimeout(loop, 100));
  loop();
}

/** Runs in the first guest's page: draws one small stroke at a time and notes when each was sent and whether the send was accepted. */
function startStrokes(intervalMs) {
  const board = window.proofBoard;
  const strokes = [];
  window.proofHoldStrokes = strokes;
  const payload = {
    x: 120,
    y: 360,
    width: 20,
    height: 0,
    angle: 0,
    strokeColor: "#1f7ad6",
    backgroundColor: "transparent",
    fillStyle: "solid",
    strokeWidth: 1,
    strokeStyle: "solid",
    roughness: 0,
    opacity: 100,
    groupIds: [],
    frameId: null,
    roundness: null,
    seed: 7,
    link: null,
    locked: false,
    boundElements: null,
    points: [
      [0, 0],
      [20, 0],
    ],
    pressures: [],
    simulatePressure: true,
    lastCommittedPoint: null,
  };
  window.proofHoldDrawing = setInterval(() => {
    const stroke = { id: crypto.randomUUID(), sentAt: Date.now(), error: null };
    strokes.push(stroke);
    const element = { id: stroke.id, type: "freedraw", version: 1, versionNonce: 7, index: "a0", isDeleted: false, payload: { ...payload, updated: stroke.sentAt } };
    window.proofClient.whiteboard
      .transport()
      .submitUpdate({ sceneId: board.sceneId, syncAll: false, elements: [element] })
      .catch((error) => {
        stroke.error = String(error?.code ?? error?.name ?? "failed");
      });
  }, intervalMs);
}

/** Runs in every other guest's page: notes when each stroke first reached it. */
function watchStrokes() {
  const arrived = {};
  window.proofHoldArrived = arrived;
  window.proofClient.whiteboard.transport().subscribe((event) => {
    if (event.type !== "snapshot" && event.type !== "update") return;
    for (const element of event.elements) arrived[element.id] ??= Date.now();
  });
}

/** Runs in the first guest's page: sends one chat message at a time, as a person would, and notes whether the send was accepted. */
function startChat(intervalMs) {
  const messages = [];
  window.proofHoldMessages = messages;
  window.proofHoldChatting = setInterval(() => {
    const message = { id: crypto.randomUUID(), sentAt: Date.now(), error: null };
    messages.push(message);
    window.proofClient.chat.send({ text: message.id }).catch((error) => {
      message.error = String(error?.code ?? error?.name ?? "failed");
    });
  }, intervalMs);
}

/** Runs in every other guest's page: notes when each chat message first showed there. */
function watchChat() {
  const read = {};
  window.proofHoldRead = read;
  window.proofClient.subscribe(() => {
    for (const { text } of window.proofClient.getSnapshot().chat.messages) read[text] ??= Date.now();
  });
}

async function openChat(pages) {
  for (const page of pages.slice(1)) await page.evaluate(watchChat);
  await pages[0].evaluate(startChat, messageIntervalMs);
}

async function openBoards(pages) {
  for (const page of pages) await page.evaluate(boardOpen);
  for (const page of pages.slice(1)) await page.evaluate(watchStrokes);
  await pages[0].evaluate(startStrokes, strokeIntervalMs);
}

// One browser after another joins a class of its own: what somebody opening their class during the release goes through. Each class
// takes a few of them only, because the API lists everybody who was ever in a class and has room for about forty people.
async function joinLoop(run, origin, joins, state) {
  while (!state.stopped) {
    const space = await createSpace(run, undefined, { reuse: false });
    const { episode, end } = await createEpisode(run, space);
    for (let joined = 0; joined < joinsPerClass && !state.stopped; joined++) {
      const join = await tryJoin(run, space, episode, origin);
      joins.push(join);
      await run.wait(Math.max(0, joinIntervalMs - join.ms));
    }
    await end();
  }
}

async function tryJoin(run, space, episode, origin) {
  const startedAt = Date.now();
  const joined = (error) => ({ startedAt, ms: Date.now() - startedAt, error });
  try {
    const guests = await launchGuests(run, space, episode, "", origin, true, 1);
    const join = joined(null);
    await guests.pages[0].evaluate(() => window.proofClient.leave());
    await guests.pages[0].context().browser().close();
    return join;
  } catch (error) {
    return joined(
      String(error?.message ?? error)
        .split("\n")[0]
        .slice(0, 160),
    );
  }
}

// Asks one origin for its health four times a second, each with its own answer, so a refusal shows as a refusal and not as a wait.
async function originLoop(url, answers, state) {
  while (!state.stopped) {
    const t = Date.now();
    fetch(url, { signal: AbortSignal.timeout(5_000), cache: "no-store" }).then(
      (response) => answers.push({ t, ms: Date.now() - t, status: response.status }),
      () => answers.push({ t, ms: Date.now() - t, status: 0 }),
    );
    await new Promise((resolve) => setTimeout(resolve, originIntervalMs));
  }
}

/** Runs in the first guest's page: a class that is about to end is no longer drawn or written in. */
function stopWriting() {
  clearInterval(window.proofHoldDrawing);
  clearInterval(window.proofHoldChatting);
}

async function readCall({ guests: { pages, participants } }) {
  await pages[0].evaluate(stopWriting);
  const guests = await Promise.all(pages.map((page) => page.evaluate(() => ({ samples: window.proofHoldSamples, arrived: window.proofHoldArrived ?? null, read: window.proofHoldRead ?? null }))));
  const sent = await pages[0].evaluate(() => ({ strokes: window.proofHoldStrokes, messages: window.proofHoldMessages }));
  return { participants, guests, ...sent };
}

/** Starts every probe on calls whose guests are live; `stop()` returns what they saw. `origins` maps a name to a health URL. */
export async function startHoldProbe(run, calls, origin, origins) {
  const state = { stopped: false };
  const joins = [];
  const answers = Object.fromEntries(Object.keys(origins).map((name) => [name, []]));
  for (const { guests } of calls) {
    await openBoards(guests.pages);
    await openChat(guests.pages);
    for (const page of guests.pages) await page.evaluate(startSampler);
  }
  const loops = [joinLoop(run, origin, joins, state), ...Object.entries(origins).map(([name, url]) => originLoop(url, answers[name], state))];
  const failed = Promise.all(loops);
  failed.catch(() => {}); // stop() reports it.
  return {
    stop: async () => {
      state.stopped = true;
      await failed;
      return { calls: await Promise.all(calls.map(readCall)), joins, answers };
    },
  };
}
