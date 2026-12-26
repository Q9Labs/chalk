// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const chunkFailure = new TypeError("Failed to fetch dynamically imported module: /assets/SpaceCall-abc123.js");

// Each test loads a fresh module so the live-call count and pending reload never leak between tests. A reload is
// observed through the "chunk_reload" failure the module announces right before it replaces the page.
async function load() {
  vi.resetModules();
  const chunkReload = await import("./chunkReload");
  const reloads: string[] = [];
  chunkReload.onPageFailure((cause) => reloads.push(cause));
  return { ...chunkReload, reloads };
}

beforeEach(() => {
  sessionStorage.clear();
  // jsdom cannot navigate; keep its "not implemented" report out of the test output.
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("reloads once for a chunk failure when no call is live", async () => {
  const { reloadAfterChunkLoadFailure, reloads } = await load();
  expect(reloadAfterChunkLoadFailure(chunkFailure)).toBe(true);
  expect(reloads).toEqual(["chunk_reload"]);
  // A second failure on the reloaded page must not loop.
  expect(reloadAfterChunkLoadFailure(chunkFailure)).toBe(false);
});

it("holds the reload while a call is live and runs it when the last call ends", async () => {
  const { markCallActive, reloadAfterChunkLoadFailure, reloads } = await load();
  const endFirst = markCallActive();
  const endSecond = markCallActive();

  expect(reloadAfterChunkLoadFailure(chunkFailure)).toBe(true);
  expect(reloads).toEqual([]);

  endFirst();
  endFirst();
  expect(reloads).toEqual([]);

  endSecond();
  expect(reloads).toEqual(["chunk_reload"]);
});

it("marks the reload that waited for the call, and the next page takes the mark once", async () => {
  const { markCallActive, reloadAfterChunkLoadFailure } = await load();
  const end = markCallActive();
  reloadAfterChunkLoadFailure(chunkFailure);
  // jsdom cannot navigate and its location cannot be stubbed, so record the URL the reload builds for location.replace.
  const built: string[] = [];
  vi.spyOn(URL.prototype, "toString").mockImplementation(function (this: URL) {
    built.push(this.href);
    return this.href;
  });
  end();
  expect(built.map((href) => new URL(href).searchParams.get("__after_call"))).toContain("1");
});

it("takes the after-call mark from the URL once", async () => {
  const { takeAfterCallReload } = await import("./page-reload");
  window.history.replaceState(null, "", "/space/design-lab?__reload=1&__after_call=1#spaceInviteToken=fixture");
  expect(takeAfterCallReload()).toBe(true);
  expect(window.location.search).toBe("?__reload=1");
  expect(window.location.hash).toBe("#spaceInviteToken=fixture");
  expect(takeAfterCallReload()).toBe(false);
  window.history.replaceState(null, "", "/");
});

it("ends a call without reloading when no chunk failed during it", async () => {
  const { markCallActive, reloads } = await load();
  markCallActive()();
  expect(reloads).toEqual([]);
});

it("ignores failures that are not chunk loads", async () => {
  const { markCallActive, reloadAfterChunkLoadFailure, reloads } = await load();
  const end = markCallActive();
  expect(reloadAfterChunkLoadFailure(new Error("boom"))).toBe(false);
  end();
  expect(reloads).toEqual([]);
});

it("lets a tab that booted fine reload again for the next deploy", async () => {
  vi.useFakeTimers();
  const { HEALTHY_BOOT_MS, installChunkLoadAutoReload, reloadAfterChunkLoadFailure, reloads } = await load();
  // The previous deploy already reloaded this tab once.
  sessionStorage.setItem("__chalk_chunk_reload_guard_v1", "1");
  installChunkLoadAutoReload();

  expect(reloadAfterChunkLoadFailure(chunkFailure)).toBe(false);
  vi.advanceTimersByTime(HEALTHY_BOOT_MS);
  expect(reloadAfterChunkLoadFailure(chunkFailure)).toBe(true);
  expect(reloads).toEqual(["chunk_reload"]);
});

it("waits for the network before the reload, which would lose the page offline", async () => {
  const { reloadAfterChunkLoadFailure, reloads } = await load();
  const network = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  vi.stubGlobal("fetch", () => Promise.reject(new TypeError("Failed to fetch")));
  expect(reloadAfterChunkLoadFailure(chunkFailure)).toBe(true);
  await new Promise((resolve) => setTimeout(resolve));
  expect(reloads).toEqual([]);

  network.mockReturnValue(true);
  window.dispatchEvent(new Event("online"));
  await vi.waitFor(() => expect(reloads).toEqual(["chunk_reload"]));
  vi.unstubAllGlobals();
});
