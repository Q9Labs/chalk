// @vitest-environment jsdom
/// <reference types="vitest/jsdom" />
import { takeTileRenders } from "../../test-support/tile-renders";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SpaceSnapshot } from "@q9labsai/chalk-client";
import { createPreviewClient, createSnapshot } from "../../test-support/preview-client";
import { Chalk } from "../chalk/Chalk";

const START = Date.parse("2026-12-25T10:00:00Z");
const at = (seconds: number) => new Date(START + seconds * 1000).toISOString();
let root: Root;

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // Node 25 and later define their own localStorage, which hides jsdom's.
  vi.stubGlobal("localStorage", jsdom.window.localStorage);
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const person = (id: string): SpaceSnapshot["participants"]["roster"][number] => ({
  participantId: id,
  displayName: id,
  role: "guest",
  eligibleRoles: [],
  capabilities: [],
  handRaised: false,
  media: { microphone: "active", camera: "inactive", screenShare: "inactive" },
  presence: { state: "connected", speaking: false, activeSpeaker: false },
});

function startCall(deadline: string | null) {
  const base = createSnapshot();
  const client = createPreviewClient({
    ...base,
    connection: { ...base.connection, status: "live", episode: { id: "episode", startedAt: at(-60), deadline } },
    self: { ...base.self, participantId: "me", displayName: "me" },
    participants: { ...base.participants, roster: ["me", "ada", "lin"].map(person) },
  });
  act(() => root.render(<Chalk client={client} spaceName="Algebra" />));
  expect(new Set(takeTileRenders())).toEqual(new Set(["me", "ada", "lin"]));
  // The first seconds hold the call's own settling, such as chrome that fades.
  pass(5);
  takeTileRenders();
  return client;
}
const pass = (seconds: number) => act(() => void vi.advanceTimersByTime(seconds * 1000));
const timer = () => document.querySelector("[data-part='call-timer']")?.textContent;
const text = () => document.body.textContent;

it("counts the call's time up without rendering anyone's tile", () => {
  startCall(null);
  expect(timer()).toBe("1:05");
  pass(1);
  expect(timer()).toBe("1:06");
  pass(3);
  expect(timer()).toBe("1:09");
  expect(takeTileRenders()).toEqual([]);
});

it("counts a time limit down without rendering anyone's tile, and still warns as it passes 5 minutes and 1 minute", () => {
  const client = startCall(at(320));
  expect(timer()).toBe("5:15 left");
  expect(text()).toContain("10 minutes left.");
  pass(14);
  expect(timer()).toBe("5:01 left");
  expect(text()).not.toContain("5 minutes left.");
  expect(takeTileRenders()).toEqual([]);

  pass(1);
  expect(timer()).toBe("5:00 left");
  expect(text()).toContain("5 minutes left.");
  act(() => document.querySelector<HTMLButtonElement>("[aria-label='Dismiss']")!.click());
  pass(30);
  expect(text()).not.toContain("5 minutes left.");

  pass(210);
  expect(timer()).toBe("1:00 left");
  expect(text()).toContain("1 minute left.");

  // The host adds time: the warning goes and the header counts up again.
  act(() => client.updateSnapshot((current) => ({ ...current, connection: { ...current.connection, episode: { ...current.connection.episode!, deadline: at(3600) } } })));
  expect(text()).not.toContain("1 minute left.");
  expect(timer()).toBe("5:20");
});
