// @vitest-environment jsdom
import { FLOATING_PUBLICATION_ATTRIBUTE, setDeviceCapability, type DeviceCapability } from "@q9labsai/chalk-client";
import { act } from "react";
import { describe, expect, it, vi } from "vitest";
import { createSnapshot } from "../../test-support/preview-client";
import { content, names, opened, person, render, t, usePopOutHarness, withPeople } from "./pop-out-harness";

usePopOutHarness();

describe("the pop-out gallery", () => {
  it("seats everyone else in the call's order, each pulling their own camera, with no self view over them", async () => {
    const { body } = await opened(withPeople(person("Ada"), person("Bo"), person("Cy")));
    expect(names(body)).toEqual(["Ada", "Bo", "Cy"]);
    expect([...body.querySelectorAll(".chalk-po-tile video")].map((video) => video.getAttribute(FLOATING_PUBLICATION_ATTRIBUTE))).toEqual(["camera-Ada", "camera-Bo", "camera-Cy"]);
    expect(body.querySelector(".chalk-po-self, .chalk-po-more")).toBeNull();
  });

  it("shows four seats and +N for the rest, counting raised hands still hidden beside it", async () => {
    const { body } = await opened(withPeople(person("Ada"), person("Bo"), person("Cy"), person("Di"), person("Ed"), person("Flo"), person("Gus", { isHandRaised: true, handRaiseOrder: 1 })));
    // The raised hand takes a seat at once.
    expect(names(body)).toHaveLength(4);
    expect(names(body)).toContain("Gus");
    expect(body.querySelector(".chalk-po-more")?.getAttribute("aria-label")).toBe("3 more people");
    // Five hands for four seats: a hand never takes another hand's seat, so one waits behind "+N".
    const hand = (order: number) => ({ isHandRaised: true, handRaiseOrder: order });
    render(true, withPeople(person("Ada", hand(4)), person("Bo", hand(5)), person("Cy"), person("Di"), person("Ed", hand(2)), person("Flo", hand(3)), person("Gus", hand(1))));
    expect(body.querySelector(".chalk-po-more")?.textContent).toBe("1+3");
    expect(body.querySelector(".chalk-po-more")?.getAttribute("aria-label")).toBe("3 more people, 1 raised hand among them");
  });

  it("caps the window at two seats on a low-tier device, following the tier as it changes", async () => {
    let tier: "low" | "high" = "low";
    const listeners = new Set<() => void>();
    const subscribe = (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    };
    setDeviceCapability({ getState: () => ({ tier, reason: "static" }), subscribe } as unknown as DeviceCapability);
    const { body } = await opened(withPeople(person("Ada"), person("Bo"), person("Cy"), person("Di")));
    expect(names(body)).toEqual(["Ada", "Bo"]);
    expect(body.querySelector(".chalk-po-more")?.textContent).toBe("+2");
    tier = "high";
    act(() => listeners.forEach((listener) => listener()));
    expect(names(body)).toEqual(["Ada", "Bo", "Cy", "Di"]);
  });

  it("shows a reaction on its sender's tile for a moment, collapsing repeats", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const now = Date.now();
      const sentAt = (id: string, ms: number) => ({ eventId: id, participantId: "Bo", displayName: "Bo", reaction: "🎉", occurredAt: new Date(now - ms).toISOString(), expiresAt: new Date(now + 5000).toISOString() });
      const base = createSnapshot();
      t.client.setSnapshot({ ...base, reactions: { active: [sentAt("1", 500), sentAt("2", 100)] } });
      const { body } = await opened(withPeople(person("Ada"), person("Bo")));
      const badge = body.querySelectorAll(".chalk-po-tile")[1]?.querySelector(".chalk-po-reaction");
      expect(badge?.getAttribute("aria-label")).toBe("Bo reacted 🎉");
      expect(badge?.textContent).toBe("🎉×2");
      await act(async () => void vi.advanceTimersByTime(2000));
      expect(body.querySelector(".chalk-po-reaction")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the gallery while a remote screen has no frame yet, already pulling the screen so it can arrive", async () => {
    const { body } = await opened(withPeople(person("Ada", { isScreenSharing: true, screenSharePublicationId: "screen-Ada" }), person("Bo")));
    expect(names(body)).toEqual(["Ada", "Bo"]);
    const screen = body.querySelector(".chalk-po-screen")!;
    expect(screen.getAttribute(FLOATING_PUBLICATION_ATTRIBUTE)).toBe("screen-Ada");
    expect(screen.hasAttribute("data-ready")).toBe(false);
  });

  it("shows the others, not the local person's own share, while they present, and lets a pin win", async () => {
    const presenting = { ...content.tiles[0]!, isScreenSharing: true, screenSharePublicationId: "mine" };
    const { body } = await opened({ ...content, tiles: [presenting, person("Ada"), person("Bo")] });
    expect(names(body)).toEqual(["Ada", "Bo"]);
    expect(body.querySelector(".chalk-po-screen")).toBeNull();
    render(true, { ...content, tiles: [presenting, person("Ada"), person("Bo")], pinnedId: "Bo" });
    expect(names(body)).toEqual(["Bo"]);
  });

  it("shows the local camera in the corner of a one-on-one window once it plays", async () => {
    // The test DOM has no media: a live track, a stream that holds it, and a video that plays on request.
    vi.stubGlobal(
      "MediaStream",
      class {
        removeTrack() {}
      },
    );
    const camera = Object.assign(new EventTarget(), { readyState: "live", muted: false }) as unknown as MediaStreamTrack;
    const { pip, body } = await opened(withPeople(person("Ada")));
    const view = pip.window as Window & typeof globalThis;
    view.HTMLMediaElement.prototype.play = () => Promise.resolve();
    render(true, { ...content, tiles: [{ ...content.tiles[0]!, isVideoEnabled: true, videoTrack: camera }, person("Ada")] });
    const video = body.querySelector<HTMLVideoElement>(".chalk-po-self video")!;
    act(() => void video.dispatchEvent(new Event("loadeddata")));
    expect(video.hasAttribute("data-playing")).toBe(true);
    expect(view.getComputedStyle(video).opacity).toBe("1");
  });

  it("shows a reaction on the local person's tile while they wait alone", async () => {
    const now = Date.now();
    const base = createSnapshot();
    t.client.setSnapshot({ ...base, reactions: { active: [{ eventId: "1", participantId: "me", displayName: "Hasan", reaction: "👏", occurredAt: new Date(now).toISOString(), expiresAt: new Date(now + 5000).toISOString() }] } });
    const { body } = await opened({ ...content, tiles: [content.tiles[0]!] });
    expect(body.querySelector(".chalk-po-tile .chalk-po-reaction")?.getAttribute("aria-label")).toBe("Hasan reacted 👏");
  });
});
