/* @vitest-environment jsdom */
/// <reference types="vitest/jsdom" />

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sameDeviceDeadline, ticketDeadline } from "./credential-clock";
import { useReportCredentialExpired } from "./problem-reports";
import { remaining, renewLease } from "./screen-annotation-helper-bridge";

const SERVER_MS = Date.UTC(2026, 11, 18);
const MINUTE = 60_000;

function minted(serverMs: number, lifetimeS: number): string {
  const iat = Math.floor(serverMs / 1000);
  return `header.${btoa(JSON.stringify({ iat, exp: iat + lifetimeS }))}.signature`;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** When Chalk Helper's lease was renewed within `forMs`, with 60-second tickets. */
async function helperRenewals(forMs: number): Promise<number[]> {
  const renewedAt: number[] = [];
  const start = performance.now();
  vi.stubGlobal("fetch", async () => {
    renewedAt.push(performance.now() - start);
    return new Response(null, { status: 204 });
  });
  const stop = new AbortController();
  const issue = async () => {
    const serverNow = SERVER_MS + performance.now() - start;
    const ticket = { ticket: minted(serverNow, 60), expiresAtMs: serverNow + 60_000 };
    return { pair: ticket, attachment: ticket, deadline: ticketDeadline(ticket, performance.now()) };
  };
  const lease = renewLease({ attachmentSecret: "secret", deadline: (await issue()).deadline, signal: stop.signal, issue });
  await vi.advanceTimersByTimeAsync(forMs);
  stop.abort();
  await lease;
  return renewedAt;
}

it.each([
  [20, [20_000, 40_000]],
  [50, [5000, 10_000, 15_000, 20_000, 25_000, 30_000, 35_000, 40_000, 45_000]],
])("on a clock %i seconds fast, Chalk Helper's lease is renewed before the Helper's own clock ends it", async (fastS, renewals) => {
  vi.setSystemTime(SERVER_MS + fastS * 1000);
  expect(await helperRenewals(49_000)).toEqual(renewals);
});

describe.each([
  ["5 minutes fast", 5 * MINUTE],
  ["5 minutes slow", -5 * MINUTE],
])("on a device clock %s", (_name, skewMs) => {
  beforeEach(() => vi.setSystemTime(SERVER_MS + skewMs));

  it("a report can be sent until its access lapses", async () => {
    const token = minted(SERVER_MS, 300);
    const seen: boolean[] = [];
    function Probe() {
      seen.push(useReportCredentialExpired(token));
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(<Probe />));
    await act(() => vi.advanceTimersByTimeAsync(299_000));
    expect(seen.at(-1)).toBe(false);
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(seen.at(-1)).toBe(true);
    await act(async () => root.unmount());
  });

  it("Chalk Helper's lease is renewed before each ticket lapses", async () => {
    expect(await helperRenewals(130_000)).toEqual([40_000, 80_000, 120_000]);
  });

  it("an expiry Chalk Helper stamps with the same clock keeps its length", () => {
    const deadline = sameDeviceDeadline(Date.now() + 40_000);
    vi.setSystemTime(Date.now() - 5 * MINUTE);
    expect(remaining(deadline)).toBe(40_000);
  });
});
