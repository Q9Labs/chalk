import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessGrant } from "../access/grant";
import { SFUError } from "../media";
import type { ConnectionDependencies, ConnectionMediaFactoryInput } from "./dependencies";
import { EpisodeStatusError } from "./episode-status";
import { createCoreTestPlatform, opaqueAccessGrant } from "../space-client/core.test.helpers";
import { createSpaceClientForPlatform } from "../space-client/space-client";
import { SEAT_REJOIN_SPACING_MS, SeatRejoinBudget } from "./seat-rejoin";

beforeEach(() => {
  vi.stubGlobal("fetch", async () => new Response(null, { status: 204 }));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Request = { readonly reason?: string };

/** A grant for another seat of the same person, as an integrator admits after the server let the first one go. */
const grantFor = (participantId: string, suffix: string): AccessGrant => {
  const grant = opaqueAccessGrant(suffix) as unknown as { subject: Record<string, unknown> };
  return { ...grant, subject: { ...grant.subject, participant_id: participantId } } as unknown as AccessGrant;
};

/** `lapsed` is what the server says became of the seat: by default its presence lease ran out. */
function call(grants: (request: Request) => AccessGrant | Response, lapsed: NonNullable<ConnectionDependencies["getSeatLapsed"]> = async () => true, episodeStatus?: ConnectionDependencies["getEpisodeStatus"]) {
  const base = createCoreTestPlatform();
  let onMediaFailure: ConnectionMediaFactoryInput["onFailure"] = () => {};
  const createMediaClient = (input: ConnectionMediaFactoryInput) => {
    onMediaFailure = input.onFailure;
    return base.dependencies.createMediaClient(input);
  };
  const getSeatLapsed = vi.fn(lapsed);
  const platform = { ...base, dependencies: { ...base.dependencies, createMediaClient, getSeatLapsed, ...(episodeStatus ? { getEpisodeStatus: episodeStatus } : {}) } };
  const requests: Request[] = [];
  const getAccess = async (request: Request) => {
    requests.push(request);
    return grants(request);
  };
  const client = createSpaceClientForPlatform({ space: "test", getAccess }, platform);
  const inactive = () => platform.emitSync({ ...platform.sync.getSnapshot(), connection: { ...platform.sync.getSnapshot().connection, phase: "terminal", terminalReason: "participant_inactive" } });
  const mediaRefused = () => onMediaFailure(new SFUError("Signal rejected", "signaling_failed", { status: 403 }));
  return { platform, client, requests, inactive, mediaRefused, getSeatLapsed, status: () => client.getSnapshot().connection.status };
}

describe("a live call whose seat the server let go", () => {
  // A hidden Safari tab froze for five minutes; the presence lease ran out and Sync ended the seat as participant_inactive on return.
  it("rejoins when Sync says the seat went inactive, instead of ending as timed out", async () => {
    const test = call(() => opaqueAccessGrant(1));
    try {
      await test.client.join({ microphone: false, camera: false });
      test.inactive();
      await vi.waitFor(() => expect(test.requests).toHaveLength(2));
      await vi.waitFor(() => expect(test.status()).toBe("live"));
      expect(test.requests.map((request) => request.reason)).toEqual(["join", "join"]);
      expect(test.client.getSnapshot().connection).toMatchObject({ timedOut: false, lastError: null });
    } finally {
      test.client.dispose();
    }
  });

  it("ends as timed out when the seat is lost again inside the spacing", async () => {
    const test = call(() => opaqueAccessGrant(1));
    try {
      await test.client.join({ microphone: false, camera: false });
      test.inactive();
      await vi.waitFor(() => expect(test.requests).toHaveLength(2));
      await vi.waitFor(() => expect(test.status()).toBe("live"));
      test.inactive();
      await vi.waitFor(() => expect(test.status()).toBe("left"));
      expect(test.client.getSnapshot().connection.timedOut).toBe(true);
      expect(test.requests).toHaveLength(2);

      await test.client.join({ microphone: false, camera: false });
      await vi.advanceTimersByTimeAsync(SEAT_REJOIN_SPACING_MS);
      test.inactive();
      await vi.waitFor(() => expect(test.requests).toHaveLength(4));
      await vi.waitFor(() => expect(test.status()).toBe("live"));
    } finally {
      test.client.dispose();
    }
  });

  // The other way back: the scheduled refresh reaches the integrator first, and it admits a new seat for the person.
  it("rejoins when an access refresh answers with a new seat, instead of failing", async () => {
    let seat = "participant-1";
    const test = call(() => grantFor(seat, seat));
    const start = test.platform.sync.start;
    test.platform.sync.start = async () => {
      await start();
      test.platform.emitSync({ ...test.platform.sync.getSnapshot(), participantId: seat });
    };
    try {
      await test.client.join({ microphone: false, camera: false });
      seat = "participant-2";
      await vi.advanceTimersByTimeAsync(250_000);
      await vi.waitFor(() => expect(test.requests.map((request) => request.reason)).toEqual(["join", "refresh", "join"]));
      await vi.waitFor(() => expect(test.status()).toBe("live"));
      expect(test.client.getSnapshot().connection.lastError).toBeNull();
    } finally {
      test.client.dispose();
    }
  });

  // A signed-in app renews the same seat: back from the freeze, the media API refuses it while the call goes on.
  it("rejoins when the media API refuses a lapsed seat while the call goes on", async () => {
    let gone = false;
    const test = call((request) => (gone && request.reason !== "join" ? Response.json({ error: { code: "participant_not_active" } }, { status: 404 }) : opaqueAccessGrant(1)));
    try {
      await test.client.join({ microphone: false, camera: false });
      gone = true;
      test.mediaRefused();
      await vi.waitFor(() => expect(test.requests.map((request) => request.reason)).toEqual(["join", "join"]));
      await vi.waitFor(() => expect(test.status()).toBe("live"));
      expect(test.client.getSnapshot().connection).toMatchObject({ timedOut: false, lastError: null });
    } finally {
      test.client.dispose();
    }
  });

  // A ChalkMeet guest's invite arrival goes with the seat, so the fresh join is refused: end where a lost seat ended before.
  it("ends as timed out, not failed, when the rejoin cannot get access", async () => {
    let calls = 0;
    const test = call(() => {
      if (calls++ === 0) return opaqueAccessGrant(1);
      throw { status: 404, error: { code: "public_invite.arrival_not_found", message: "Arrival not found" } };
    });
    try {
      await test.client.join({ microphone: false, camera: false });
      test.inactive();
      await vi.waitFor(() => expect(test.requests).toHaveLength(2));
      await vi.waitFor(() => expect(test.status()).toBe("left"));
      expect(test.client.getSnapshot().connection).toMatchObject({ timedOut: true, lastError: null });
    } finally {
      test.client.dispose();
    }
  });

  it("does not rejoin a seat the host removed", async () => {
    const test = call(() => opaqueAccessGrant(1));
    try {
      await test.client.join({ microphone: false, camera: false });
      test.platform.emitSync({ ...test.platform.sync.getSnapshot(), connection: { ...test.platform.sync.getSnapshot().connection, phase: "terminal", terminalReason: "participant_removed" } });
      await vi.waitFor(() => expect(test.status()).toBe("left"));
      expect(test.client.getSnapshot().connection.removedByHost).toBe(true);
      expect(test.requests).toHaveLength(1);
    } finally {
      test.client.dispose();
    }
  });
});

// A removal the client did not see (its socket was down) reads exactly like a lapsed seat: only the server can tell them apart.
describe("a live call whose seat was taken away on purpose", () => {
  const notLapsed = async () => false;
  const unreadable = async () => Promise.reject(new TypeError("offline"));

  it.each([
    ["the server says the seat did not lapse", notLapsed],
    ["the server cannot be asked", unreadable],
  ])("stays ended when Sync reports the seat inactive and %s", async (_name, lapsed) => {
    const test = call(() => opaqueAccessGrant(1), lapsed);
    try {
      await test.client.join({ microphone: false, camera: false });
      test.inactive();
      await vi.waitFor(() => expect(test.status()).toBe("left"));
      expect(test.client.getSnapshot().connection.timedOut).toBe(true);
      expect(test.requests.map((request) => request.reason)).toEqual(["join"]);
    } finally {
      test.client.dispose();
    }
  });

  it("does not slip back in through an access refresh the app answers with a new seat", async () => {
    let seat = "participant-1";
    const test = call(() => grantFor(seat, seat), notLapsed);
    const start = test.platform.sync.start;
    test.platform.sync.start = async () => {
      await start();
      test.platform.emitSync({ ...test.platform.sync.getSnapshot(), participantId: seat });
    };
    try {
      await test.client.join({ microphone: false, camera: false });
      seat = "participant-2";
      await vi.advanceTimersByTimeAsync(250_000);
      await vi.waitFor(() => expect(test.status()).toBe("failed"));
      expect(test.requests.map((request) => request.reason)).toEqual(["join", "refresh"]);
    } finally {
      test.client.dispose();
    }
  });

  it("does not slip back in through refused media either", async () => {
    const test = call(() => opaqueAccessGrant(1), notLapsed);
    try {
      await test.client.join({ microphone: false, camera: false });
      test.mediaRefused();
      await vi.waitFor(() => expect(test.status()).toBe("failed"));
      expect(test.requests.map((request) => request.reason)).toEqual(["join"]);
    } finally {
      test.client.dispose();
    }
  });

  it("never asks after a removal Sync reported", async () => {
    const test = call(() => opaqueAccessGrant(1));
    try {
      await test.client.join({ microphone: false, camera: false });
      test.platform.emitSync({ ...test.platform.sync.getSnapshot(), connection: { ...test.platform.sync.getSnapshot().connection, phase: "terminal", terminalReason: "participant_removed" } });
      await vi.waitFor(() => expect(test.status()).toBe("left"));
      expect(test.client.getSnapshot().connection.removedByHost).toBe(true);
      expect(test.getSeatLapsed).not.toHaveBeenCalled();
      expect(test.requests).toHaveLength(1);
    } finally {
      test.client.dispose();
    }
  });

  // Leave is already waiting behind the lost seat's frame when the lifecycle gets to it.
  it("stays left when Leave is pressed just before the lifecycle hears of the lost seat", async () => {
    const test = call(() => opaqueAccessGrant(1));
    try {
      await test.client.join({ microphone: false, camera: false });
      test.inactive();
      await test.client.leave().catch(() => undefined);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(test.status()).toBe("left");
      expect(test.requests).toHaveLength(1);
    } finally {
      test.client.dispose();
    }
  });

  // The lost seat is being torn down by then, and the fresh join is not queued yet.
  it("stays left when Leave is pressed as the call turns to reconnecting", async () => {
    const test = call(() => opaqueAccessGrant(1));
    try {
      await test.client.join({ microphone: false, camera: false });
      let left: Promise<unknown> | undefined;
      test.client.subscribe(() => {
        if (test.status() === "reconnecting") left ??= test.client.leave().catch(() => undefined);
      });
      test.inactive();
      await vi.waitFor(() => expect(left).toBeDefined());
      await left;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(test.status()).toBe("left");
      expect(test.requests).toHaveLength(1);
    } finally {
      test.client.dispose();
    }
  });

  it("stays left when Leave is pressed while the seat is being read", async () => {
    const read = Promise.withResolvers<boolean>();
    const test = call(
      () => opaqueAccessGrant(1),
      () => read.promise,
    );
    try {
      await test.client.join({ microphone: false, camera: false });
      test.inactive();
      await vi.waitFor(() => expect(test.getSeatLapsed).toHaveBeenCalled());
      const left = test.client.leave().catch(() => undefined);
      read.resolve(true);
      await left;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(test.status()).toBe("left");
      expect(test.requests).toHaveLength(1);
    } finally {
      test.client.dispose();
    }
  });
});

describe("a lapsed seat whose media credential has expired too", () => {
  // The Episode status read refuses the old credential, so without asking about the seat first the call would wait a minute.
  it("rejoins at once", async () => {
    let gone = false;
    const test = call(
      (request) => (gone && request.reason !== "join" ? Response.json({ error: { code: "participant_not_active" } }, { status: 404 }) : opaqueAccessGrant(1)),
      async () => true,
      async () => Promise.reject(new EpisodeStatusError(401)),
    );
    try {
      await test.client.join({ microphone: false, camera: false });
      gone = true;
      test.mediaRefused();
      await vi.waitFor(() => expect(test.requests.filter((request) => request.reason === "join")).toHaveLength(2));
      await vi.waitFor(() => expect(test.status()).toBe("live"));
    } finally {
      test.client.dispose();
    }
  });
});

describe("SeatRejoinBudget", () => {
  it("allows one rejoin per spacing", () => {
    const budget = new SeatRejoinBudget();
    expect(budget.take(1_000)).toBe(true);
    expect(budget.take(1_000 + SEAT_REJOIN_SPACING_MS - 1)).toBe(false);
    expect(budget.take(1_000 + SEAT_REJOIN_SPACING_MS)).toBe(true);
  });
});
