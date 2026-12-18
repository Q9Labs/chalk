/* @vitest-environment jsdom */
/// <reference types="vitest/jsdom" />

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sameDeviceDeadline, tokenDeadline } from "./credential-clock";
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
    const renewedAt: number[] = [];
    vi.stubGlobal("fetch", async () => {
      renewedAt.push(performance.now() - start);
      return new Response(null, { status: 204 });
    });
    const start = performance.now();
    const stop = new AbortController();
    const issue = async () => {
      const ticket = { ticket: minted(SERVER_MS + performance.now() - start, 60), expiresAtMs: SERVER_MS + performance.now() - start + 60_000 };
      return { pair: ticket, attachment: ticket, deadline: tokenDeadline(ticket.ticket, performance.now()) };
    };
    const lease = renewLease({ attachmentSecret: "secret", deadline: (await issue()).deadline, signal: stop.signal, issue });
    await vi.advanceTimersByTimeAsync(130_000);
    stop.abort();
    await lease;
    expect(renewedAt).toEqual([40_000, 80_000, 120_000]);
  });

  it("an expiry Chalk Helper stamps with the same clock keeps its length", () => {
    const deadline = sameDeviceDeadline(Date.now() + 40_000);
    vi.setSystemTime(Date.now() - 5 * MINUTE);
    expect(remaining(deadline)).toBe(40_000);
  });
});
