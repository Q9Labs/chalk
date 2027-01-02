import { afterEach, expect, it, vi } from "vitest";
import { takeEarlySession } from "./session-request";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("holds an answer that is already here until React has taken over the page, and gives it once", async () => {
  vi.useFakeTimers();
  const answer = new Response(null, { status: 401 });
  vi.stubGlobal("window", { chalkEarlySession: Promise.resolve(answer) });
  let given: Response | undefined;
  void takeEarlySession()?.then((response) => (given = response));
  await vi.advanceTimersByTimeAsync(0);
  expect(given).toBeUndefined();
  await vi.runAllTimersAsync();
  expect(given).toBe(answer);
  expect(takeEarlySession()).toBeUndefined();
});
