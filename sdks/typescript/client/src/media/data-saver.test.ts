import { expect, it, vi } from "vitest";
import { RemoteSpeaker } from "./data-saver";
import { FakePeerConnection } from "./fake-peer-connection.test.helpers";
import { createSfuHarness, fakeStream, versionedPublicationID } from "./sfu.test.helpers";
import { NO_CAPABILITIES } from "./sfu-limits";
import type { SFUPublication } from "./types";

// One stats window is a second; RMS 0.1 is speech, 0.001 is a quiet room.
const SPEECH = 0.1;
const QUIET = 0.001;
const NOTHING_SENT = new Map<string, number>();

function audioRow(trackIdentifier: string, rms: number, seconds: number): RTCStats {
  return { id: `inbound-${trackIdentifier}`, timestamp: 0, type: "inbound-rtp", kind: "audio", trackIdentifier, audioLevel: rms, totalAudioEnergy: rms * rms * seconds, totalSamplesDuration: seconds } as RTCStats;
}

it("keeps the speaker through silence and moves to another voice only after it leads two windows in a row", () => {
  const speaker = new RemoteSpeaker();
  const microphones = new Map([
    ["mic-a", "participant-a"],
    ["mic-b", "participant-b"],
  ]);
  // Energy accumulates, so window n reports the totals up to second n.
  const energy = { "mic-a": 0, "mic-b": 0 };
  const window = (second: number, levels: Readonly<Record<"mic-a" | "mic-b", number>>) => {
    for (const id of ["mic-a", "mic-b"] as const) energy[id] += levels[id] * levels[id];
    return new Map((["mic-a", "mic-b"] as const).map((id) => [id, { ...audioRow(id, levels[id], second), totalAudioEnergy: energy[id] }])) as unknown as RTCStatsReport;
  };

  expect(speaker.observe(window(1, { "mic-a": SPEECH, "mic-b": QUIET }), microphones, NOTHING_SENT)).toBe(true);
  expect(speaker.participantId).toBe("participant-a");
  expect(speaker.observe(window(2, { "mic-a": QUIET, "mic-b": QUIET }), microphones, NOTHING_SENT)).toBe(false);
  expect(speaker.observe(window(3, { "mic-a": QUIET, "mic-b": SPEECH }), microphones, NOTHING_SENT)).toBe(false);
  expect(speaker.participantId).toBe("participant-a");
  expect(speaker.observe(window(4, { "mic-a": QUIET, "mic-b": SPEECH }), microphones, NOTHING_SENT)).toBe(true);
  expect(speaker.participantId).toBe("participant-b");
  // A speaker whose microphone is no longer received is gone at once.
  expect(speaker.observe(window(5, { "mic-a": QUIET, "mic-b": QUIET }), new Map([["mic-a", "participant-a"]]), NOTHING_SENT)).toBe(true);
  expect(speaker.participantId).toBeNull();
});

it("keeps the speaker when another voice is only as loud, so two people at one level do not trade the video", () => {
  const speaker = new RemoteSpeaker();
  const microphones = new Map([
    ["mic-a", "participant-a"],
    ["mic-b", "participant-b"],
  ]);
  const playout = new Map() as unknown as RTCStatsReport;
  speaker.observe(playout, microphones, new Map([["mic-a", SPEECH], ["mic-b", QUIET]]));
  for (let window = 0; window < 4; window++) expect(speaker.observe(playout, microphones, new Map([["mic-a", SPEECH], ["mic-b", SPEECH * 1.2]]))).toBe(false);
  expect(speaker.participantId).toBe("participant-a");
});

it("hears a voice the browser does not play out from the level its packets carry", () => {
  // A muted or blocked element gains no playout energy: Chrome reports zero energy and level for it.
  const silentPlayout = (seconds: number) => new Map(["mic-a", "mic-b"].map((id) => [id, { ...audioRow(id, 0, seconds), totalAudioEnergy: 0 }])) as unknown as RTCStatsReport;
  const speaker = new RemoteSpeaker();
  const microphones = new Map([
    ["mic-a", "participant-a"],
    ["mic-b", "participant-b"],
  ]);
  expect(
    speaker.observe(
      silentPlayout(1),
      microphones,
      new Map([
        ["mic-a", QUIET],
        ["mic-b", SPEECH],
      ]),
    ),
  ).toBe(true);
  expect(speaker.participantId).toBe("participant-b");
});

const CAMERA_2 = versionedPublicationID("connection-2", "1", "camera-2");
const CAMERA_3 = versionedPublicationID("connection-3", "1", "camera-3");
const PUBLICATIONS: readonly SFUPublication[] = [
  { participantId: "participant-2", source: "microphone", publicationId: versionedPublicationID("connection-2", "0", "microphone-2") },
  { participantId: "participant-2", source: "camera", publicationId: CAMERA_2 },
  { participantId: "participant-3", source: "microphone", publicationId: versionedPublicationID("connection-3", "0", "microphone-3") },
  { participantId: "participant-3", source: "camera", publicationId: CAMERA_3 },
];

function createHarness() {
  const h = createSfuHarness({ bootstrap: { connectionId: "connection-1", iceServers: [], capabilities: { ...NO_CAPABILITIES, subscriptionState: true } } }, (autoConnect) => new FakePeerConnection(autoConnect));
  h.transport.snapshot = { incarnation: 1, sequence: 1, publications: PUBLICATIONS };
  return h;
}
type Harness = ReturnType<typeof createHarness>;

const remote = (h: Harness, publicationId: string) => h.client.getSnapshot().remoteTracks.find((track) => track.publicationId === publicationId);
const pulledCameras = (h: Harness) => h.transport.addInputs.flatMap((input) => input.tracks).filter((track) => track.trackName.startsWith("camera"));
const pauses = (h: Harness, trackName: string) =>
  h.transport.updateInputs
    .flatMap((input) => input.tracks)
    .filter((track) => track.trackName === trackName && track.paused !== undefined)
    .map((track) => track.paused);

/** The Participant's voice reaches this client: through playout energy, or only through its packets' levels when the browser does not play it out. */
function speaks(h: Harness, participantId: string, heard: "played" | "packets" = "played"): void {
  const microphone = h.client.getSnapshot().remoteTracks.find((track) => track.participantId === participantId && track.source === "microphone")!;
  if (heard === "played") h.peers.at(-1)!.extraStats = [audioRow(microphone.track.id, SPEECH, 1)];
  else h.peers.at(-1)!.sentLevels.set(microphone.track.id, SPEECH);
}

it("joins with low_video pulling only audio, then pulls the speaker's camera alone, at the lowest layer", async () => {
  const h = createHarness();
  h.client.setDataSaver("low_video");
  await h.client.start(fakeStream());
  await vi.waitFor(() => expect(h.client.getSnapshot().remoteTracks.filter((track) => track.source === "microphone")).toHaveLength(2));
  expect(pulledCameras(h)).toEqual([]);

  speaks(h, "participant-3");
  await vi.waitFor(() => expect(remote(h, CAMERA_3)).toBeDefined(), { timeout: 3000 });
  expect(pulledCameras(h)).toEqual([expect.objectContaining({ trackName: "camera-3", simulcast: expect.objectContaining({ preferredRid: "l" }) })]);
  expect(remote(h, CAMERA_3)?.heldForDataSaver).toBeUndefined();
});

it("pauses every other camera in place when low_video turns on mid-call, all of them in audio_only, and resumes them when it turns off", async () => {
  const h = createHarness();
  await h.client.start(fakeStream());
  await vi.waitFor(() => expect(h.client.getSnapshot().remoteTracks).toHaveLength(4));
  expect(pulledCameras(h).map((track) => track.simulcast?.preferredRid)).toEqual(["h", "h"]);

  h.client.setDataSaver("low_video");
  // Nobody has spoken yet, so no camera is let through; the UI is told at once, before the SFU answers.
  expect(remote(h, CAMERA_2)?.heldForDataSaver).toBe(true);
  await vi.waitFor(() => expect([pauses(h, "camera-2"), pauses(h, "camera-3")]).toEqual([[true], [true]]));

  speaks(h, "participant-2", "packets");
  await vi.waitFor(() => expect(pauses(h, "camera-2")).toEqual([true, false]), { timeout: 3000 });
  expect(pauses(h, "camera-3")).toEqual([true]);
  expect([remote(h, CAMERA_2)?.heldForDataSaver, remote(h, CAMERA_3)?.heldForDataSaver]).toEqual([undefined, true]);

  h.client.setDataSaver("audio_only");
  await vi.waitFor(() => expect(pauses(h, "camera-2")).toEqual([true, false, true]));

  h.client.setDataSaver("off");
  await vi.waitFor(() =>
    expect([pauses(h, "camera-2"), pauses(h, "camera-3")]).toEqual([
      [true, false, true, false],
      [true, false],
    ]),
  );
  expect(h.client.getSnapshot().remoteTracks.some((track) => track.heldForDataSaver)).toBe(false);
  // Pausing in place keeps every receiver, so nothing was pulled again.
  expect(pulledCameras(h)).toHaveLength(2);
});
