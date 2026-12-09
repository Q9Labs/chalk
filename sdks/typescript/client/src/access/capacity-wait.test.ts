import { describe, expect, it } from "vitest";
import { CAPACITY_WAIT_BUDGET_MS, capacityWaitDelayMs, fetchWaitingForCapacity, type CapacityWait } from "./capacity-wait";

const waitForRoom = (retryAfter = "10") => Response.json({ error: { code: "media.capacity_wait", message: "Room for this call is starting" } }, { status: 503, headers: { "Retry-After": retryAfter } });

function scriptedFetch(answers: (() => Response)[]) {
  const bodies: (string | undefined)[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    bodies.push(input instanceof Request ? await input.text() : (init?.body as string | undefined));
    const next = answers.shift();
    if (!next) throw new Error("no answer left");
    return next();
  };
  return { fetch, bodies };
}

function fakeTime() {
  let now = 0;
  const slept: number[] = [];
  return { slept, now: () => now, sleep: async (ms: number) => void (slept.push(ms), (now += ms)) };
}

describe("fetchWaitingForCapacity", () => {
  it("sends the same request again after each jittered wait until room is ready", async () => {
    const { fetch, bodies } = scriptedFetch([() => waitForRoom("10"), () => waitForRoom("10"), () => Response.json({ ok: true })]);
    const time = fakeTime();
    const waits: CapacityWait[] = [];
    const randoms = [0, 1];
    const waiting = fetchWaitingForCapacity(fetch, { ...time, random: () => randoms.shift() ?? 0.5, onCapacityWait: (wait) => waits.push(wait) });
    const response = await waiting("https://api.test/arrive", { method: "POST", body: '{"display_name":"Ada"}' });
    expect(response.status).toBe(200);
    expect(time.slept).toEqual([8000, 12000]);
    expect(waits).toEqual([
      { waitedMs: 0, nextAttemptMs: 8000 },
      { waitedMs: 8000, nextAttemptMs: 12000 },
    ]);
    expect(bodies).toEqual(['{"display_name":"Ada"}', '{"display_name":"Ada"}', '{"display_name":"Ada"}']);
  });

  it("returns the last capacity wait once about three minutes have passed", async () => {
    const { fetch } = scriptedFetch(Array.from({ length: 20 }, () => () => waitForRoom("30")));
    const time = fakeTime();
    const response = await fetchWaitingForCapacity(fetch, { ...time, random: () => 0.5 })("https://api.test/arrive");
    expect(response.status).toBe(503);
    expect(time.slept.reduce((total, ms) => total + ms, 0)).toBeLessThanOrEqual(CAPACITY_WAIT_BUDGET_MS);
    expect(time.slept).toHaveLength(6);
  });

  it("returns any other failure at once", async () => {
    const { fetch } = scriptedFetch([() => Response.json({ error: { code: "media.unavailable", message: "" } }, { status: 503, headers: { "Retry-After": "5" } })]);
    const time = fakeTime();
    const response = await fetchWaitingForCapacity(fetch, time)("https://api.test/arrive");
    expect(response.status).toBe(503);
    expect(time.slept).toEqual([]);
  });

  it("stops asking once the caller aborts during a wait", async () => {
    const { fetch, bodies } = scriptedFetch([() => waitForRoom("10"), () => Response.json({ ok: true })]);
    const caller = new AbortController();
    const waiting = fetchWaitingForCapacity(fetch, { signal: caller.signal, onCapacityWait: () => setTimeout(() => caller.abort(new Error("the visitor left")), 0) });
    await expect(waiting("https://api.test/arrive", { method: "POST", body: "{}" })).rejects.toThrow("the visitor left");
    expect(bodies).toHaveLength(1);
  });
});

describe("capacityWaitDelayMs", () => {
  it("spreads the server's wait by a fifth either way and never waits longer than 30 seconds", () => {
    expect(capacityWaitDelayMs(20000, () => 0)).toBe(16000);
    expect(capacityWaitDelayMs(20000, () => 1)).toBe(24000);
    expect(capacityWaitDelayMs(60000, () => 1)).toBe(30000);
  });
});
