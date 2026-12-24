import { expect, it, vi } from "vitest";
import { bindConnectionMediaClient } from "../connection/production";
import type { ConnectionSyncClient } from "../connection/dependencies";
import { FakeTrack, createSfuHarness, versionedPublicationID } from "../media/sfu.test.helpers";
import { NEVER, OPERATION_MS, SlowPeerConnection } from "../media/slow-peer-connection.test.helpers";
import { SFUError, type SFUBootstrap, type SFUSignalingTransport, type SFUTrackRequest } from "../media/types";
import { V1LiveTargetCoordinator } from "../sync/v1-live-target-coordinator";
import { stream } from "./capture.test.helpers";
import { createCoreTestPlatform, opaqueAccessGrant } from "./core.test.helpers";
import { createSpaceClientForPlatform } from "./space-client";

// The real space client, Sync target coordinator and media client, over a server and a browser that take their time.
const ANSWER_MS = 80;
const CAPTURE_MS = 60;
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Notes when the page switches the microphone on, so a moment of sound after the mute shows too. */
class WatchedMicrophone extends FakeTrack {
  readonly switchedOn: number[] = [];
  #on = true;
  constructor() {
    super("microphone", "audio");
    Object.defineProperty(this, "enabled", {
      get: () => this.#on,
      set: (on: boolean) => {
        this.#on = on;
        if (on) this.switchedOn.push(Date.now());
      },
    });
  }
}

/** Handing a sender its track takes a browser a moment too. */
class SlowSenderConnection extends SlowPeerConnection {
  override addTransceiver(track: MediaStreamTrack, init?: RTCRtpTransceiverInit) {
    const transceiver = super.addTransceiver(track, init);
    const { sender } = transceiver;
    const replaceTrack = sender.replaceTrack.bind(sender);
    sender.replaceTrack = async (next) => {
      await wait(OPERATION_MS);
      return replaceTrack(next);
    };
    return transceiver;
  }
}

/** Every request reaches the server after half of the time and is answered after the other half. */
function slowServer(transport: SFUSignalingTransport & { readonly localPublications: Map<string, unknown> }) {
  const paused = new Map<string, boolean>();
  let deadConnection = "";
  let lostResumes = 0;
  const slow = <I extends { readonly connectionId?: string }, O>(run: (input: I) => Promise<O>) => {
    return async (input: I): Promise<O> => {
      await wait(ANSWER_MS / 2);
      try {
        if (input?.connectionId !== undefined && input.connectionId === deadConnection) throw new SFUError("session gone", "signaling_failed", { status: 404, retryableConnection: true });
        return await run(input);
      } finally {
        await wait(ANSWER_MS / 2);
      }
    };
  };
  const update = transport.updateTracks!.bind(transport);
  Object.assign(transport, {
    addTracks: slow(transport.addTracks.bind(transport)),
    closeTracks: slow(transport.closeTracks.bind(transport)),
    renegotiate: slow(transport.renegotiate.bind(transport)),
    listPublications: slow(transport.listPublications.bind(transport)),
    updateTracks: slow(async (input: Parameters<typeof update>[0]) => {
      for (const track of input.tracks as readonly (SFUTrackRequest & { readonly paused?: boolean })[]) if (track.publicationId && track.paused !== undefined) paused.set(track.publicationId, track.paused);
      if (lostResumes > 0 && input.tracks.some((track) => track.location === "local" && "paused" in track && track.paused === false)) {
        lostResumes -= 1;
        throw new SFUError("the answer got lost", "signaling_failed", { status: 503 });
      }
      return update(input);
    }),
  });
  return {
    restart: () => {
      deadConnection = "connection-1";
      transport.localPublications.clear();
    },
    loseResumeAnswers: (count: number) => void (lostResumes = count),
    /** What the server forwards to the others. */
    forwarded: () => [...transport.localPublications.keys()].filter((publicationId) => !paused.get(publicationId)),
  };
}

async function mutedCall() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
  const microphone = new WatchedMicrophone();
  const bootstrap = (connectionId: string): SFUBootstrap => ({ connectionId, iceServers: [], capabilities: { iceRestart: false, pullPublished: false, subscriptionState: false, muteInPlace: true } });
  const replaceMediaConnection = async () => {
    await wait(ANSWER_MS);
    return bootstrap("connection-2");
  };
  const h = createSfuHarness({ bootstrap: bootstrap("connection-1"), replaceMediaConnection }, (autoConnect) => new SlowSenderConnection(autoConnect, NEVER));
  h.transport.uniqueRemoteMids = true;
  const others = (connectionId: string) => ({ participantId: "participant-2", source: "microphone" as const, publicationId: versionedPublicationID(connectionId, "0", "microphone") });
  h.transport.snapshot = { incarnation: 1, sequence: 1, publications: [others("before")] };
  const server = slowServer(h.transport);
  const media = bindConnectionMediaClient(h.client, (input) => h.client.restart(input as SFUBootstrap));
  const platform = createCoreTestPlatform();
  let captured = false;
  const openMicrophone = async () => {
    await wait(CAPTURE_MS);
    captured = true;
    return stream([microphone as unknown as MediaStreamTrack]);
  };
  const targets: V1LiveTargetCoordinator = new V1LiveTargetCoordinator({
    mediaPlane: media,
    requestIds: undefined,
    retryDelayMs: undefined,
    clock: () => platform.dependencies.clock as never,
    participantId: () => "participant-1",
    isLive: () => true,
    requestIdInUse: () => false,
    assertCapacity: () => {},
    stateChanged: () => {},
    sendIfLive: (frame) => {
      if (frame.type !== "live_target") return;
      void wait(ANSWER_MS).then(() => {
        const publicationId = h.client.getSnapshot().localTracks.find((track) => track.source === "microphone")?.publicationId ?? null;
        platform.emitSync({ ...platform.sync.getSnapshot(), media: { items: [{ participantId: "participant-1", source: "microphone", enabled: frame.enabled, publicationId }] } as never });
        targets.receive({ type: "live_target_result", operation_id: frame.operation_id, name: frame.name, outcome: "confirmed", error_code: null });
      });
    },
  });
  const sync: ConnectionSyncClient = { ...platform.sync, setMicrophoneEnabled: (enabled) => targets.send("set_microphone_enabled", "microphone", enabled) };
  const client = createSpaceClientForPlatform(
    { space: "space-1", getAccess: async () => opaqueAccessGrant("test") },
    {
      ...platform,
      dependencies: {
        ...platform.dependencies,
        // Read at each call: the platform was made before the test's own timers.
        clock: { now: () => Date.now(), setTimeout: (callback, ms) => setTimeout(callback, ms), clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) },
        mediaDevices: { getUserMedia: openMicrophone, getDisplayMedia: async () => stream([]), enumerateDevices: async () => [], releaseTrack: (released) => released.stop() },
        createMediaClient: () => media,
        createSyncClient: () => sync,
      },
    },
  );
  const joined = client.join({ microphone: false, camera: false });
  await vi.advanceTimersByTimeAsync(2000);
  await joined;
  const turn = (on: boolean) => void client.media.setMicrophoneEnabled(on).catch(() => {});
  /** The call server restarts under the call, and somebody who is back makes the page look at its connection. */
  const restart = () => {
    server.restart();
    h.transport.snapshot = { incarnation: 1, sequence: 50, publications: [others("after")] };
    h.client.remotePublicationsChanged();
  };
  const sending = () => h.peers.filter((peer) => !peer.closed).flatMap((peer) => peer.getSenders().filter((sender) => sender.track === (microphone as unknown)));
  const recording = () => captured && microphone.enabled && microphone.readyState === "live";
  return { h, client, microphone, server, turn, restart, sending, recording };
}

type Case = { readonly parked: boolean; readonly swapAt: number | null; readonly answersLost?: number };

/** What is still on 5 s after the last tap, for a mute `muteAt` ms after the unmute. Empty means muted. */
async function leftOn({ parked, swapAt, answersLost = 0 }: Case, muteAt: number | null): Promise<readonly string[]> {
  const call = await mutedCall();
  try {
    if (parked) {
      call.turn(true);
      await vi.advanceTimersByTimeAsync(2000);
      call.turn(false);
      await vi.advanceTimersByTimeAsync(2000);
    }
    call.server.loseResumeAnswers(answersLost);
    let mutedAt = Number.POSITIVE_INFINITY;
    const events = [
      { at: 0, run: () => call.turn(true) },
      ...(swapAt === null ? [] : [{ at: swapAt, run: call.restart }]),
      ...(muteAt === null
        ? []
        : [
            {
              at: muteAt,
              run: () => {
                mutedAt = Date.now();
                call.turn(false);
              },
            },
          ]),
    ].toSorted((a, b) => a.at - b.at);
    let now = events[0]!.at;
    for (const event of events) {
      if (event.at > now) await vi.advanceTimersByTimeAsync(event.at - now);
      now = Math.max(now, event.at);
      event.run();
    }
    await vi.advanceTimersByTimeAsync(5000);
    return [
      ...(call.server.forwarded().length > 0 ? ["the server forwards it"] : []),
      ...(call.sending().length > 0 ? ["a sender holds it"] : []),
      ...(call.recording() ? ["the track is on"] : []),
      ...(call.client.getSnapshot().media.local.microphone.state === "disabled" ? [] : ["the button shows it on"]),
      ...(call.microphone.switchedOn.some((at) => at > mutedAt) ? ["it was switched on after the mute"] : []),
    ];
  } finally {
    call.client.dispose();
    call.h.client.stop();
    vi.useRealTimers();
  }
}

// Every 5 ms, and each millisecond while the browser hands the sender its track.
const MUTES_AT = [1, 2, 3, 4, ...Array.from({ length: 101 }, (_, step) => step * 5)];
const CASES: readonly (Case & { readonly name: string })[] = [
  { name: "a first unmute", parked: false, swapAt: null },
  { name: "an unmute of a parked microphone", parked: true, swapAt: null },
  { name: "an unmute of a parked microphone whose resume arrives but whose answer is lost", parked: true, swapAt: null, answersLost: 1 },
  { name: "a first unmute while the call server restarts", parked: false, swapAt: 0 },
  { name: "an unmute of a parked microphone while the call server restarts", parked: true, swapAt: 0 },
];

it.each(CASES)("is on after $name", async (input) => {
  expect(await leftOn(input, null)).toEqual(["the server forwards it", "a sender holds it", "the track is on", "the button shows it on"]);
});

it.each(CASES)("is off whenever the mute comes, 0 to 500 ms after $name", { timeout: 60_000 }, async (input) => {
  const wrong: Record<number, readonly string[]> = {};
  for (const muteAt of MUTES_AT) {
    const on = await leftOn(input, muteAt);
    if (on.length > 0) wrong[muteAt] = on;
  }
  expect(wrong).toEqual({});
});
