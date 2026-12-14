// @vitest-environment jsdom
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CallDialogContent } from "./CallDialogContent";
import type { VoiceNote, VoiceRecorder, VoiceRecorderState } from "./report/voice-recorder";
import type { ProblemReport } from "./space-header-contract";

let root: Root | undefined;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let next = 0;
  URL.createObjectURL = () => `blob:test-${next++}`;
  URL.revokeObjectURL = () => undefined;
});
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
});

/** A recorder the test drives by hand. It records what the dialog asked of the microphone. */
function handRecorder() {
  let state: VoiceRecorderState = { status: "idle" };
  const listeners = new Set<() => void>();
  const calls: string[] = [];
  const set = (next: VoiceRecorderState) => {
    state = next;
    for (const listener of listeners) listener();
  };
  const note: VoiceNote = { file: new File(["opus"], "voice-note.webm", { type: "audio/webm" }), url: "blob:note", durationMs: 14_000, peaks: [0.2, 0.6, 0.4] };
  const recorder: VoiceRecorder = {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start: async (deviceId) => {
      calls.push(`start:${deviceId ?? "default"}`);
      set({ status: "recording", elapsedMs: 7000, levels: [0.1, 0.5, 0.3] });
    },
    stop: async () => {
      calls.push("stop");
      if (state.status === "recording") set({ status: "recorded", note });
      return state.status === "recorded" ? state.note : undefined;
    },
    discard: () => {
      calls.push("discard");
      set({ status: "idle" });
    },
  };
  return { recorder, calls, note, fail: (message: string) => set({ status: "failed", message }) };
}

function mount(options: { readonly open?: boolean; readonly recorder?: VoiceRecorder | null; readonly live?: boolean; readonly onReport?: (report: ProblemReport) => void } = {}) {
  const host = document.body.appendChild(document.createElement("div"));
  host.setAttribute("data-chalk", "");
  const focusScope = createRef<HTMLElement>();
  root ??= createRoot(host);
  const render = (open: boolean) =>
    act(() =>
      root?.render(<CallDialogContent kind="report" open={open} onClose={() => render(false)} onReportProblem={options.onReport ?? (() => undefined)} diagnostics="" focusScope={focusScope} voiceRecorder={options.recorder ?? null} microphoneLiveInCall={options.live} microphoneId="call-mic" />),
    );
  render(options.open ?? true);
  return { rerender: render };
}

const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((candidate) => candidate.getAttribute("aria-label") === name || candidate.textContent?.trim() === name);
const press = async (name: string) => {
  const target = button(name);
  expect(target, `a "${name}" button`).toBeDefined();
  await act(async () => target?.click());
};
const paste = async (files: readonly File[]) => {
  const form = document.querySelector("form.chalk-shell-report");
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: { files, items: [] } });
  await act(async () => {
    form?.dispatchEvent(event);
    await Promise.resolve();
  });
  return event;
};

it("sends a pasted screenshot on its own, with no typing", async () => {
  const reports: ProblemReport[] = [];
  mount({ onReport: (report) => void reports.push(report) });
  expect(button("Send report")?.disabled).toBe(true);
  const screenshot = new File([new Uint8Array(64)], "image.png", { type: "image/png" });
  const event = await paste([screenshot]);
  expect(event.defaultPrevented).toBe(true);
  expect(document.querySelector('img[alt="Attachment 1: image.png"]')).not.toBeNull();
  expect(button("Send report")?.disabled).toBe(false);
  await press("Send report");
  expect(reports).toEqual([{ description: "", diagnostics: undefined, attachments: [screenshot] }]);
  expect(document.body.textContent).toContain("Thanks. We’ll look into it.");
});

it("leaves text pastes to the text box", async () => {
  mount();
  const event = await paste([]);
  expect(event.defaultPrevented).toBe(false);
});

it("removes an attachment in one click and caps how many can be added", async () => {
  mount();
  const shots = Array.from({ length: 5 }, (_, index) => new File(["x"], `shot-${index}.png`, { type: "image/png" }));
  await paste(shots);
  expect(document.querySelectorAll(".chalk-report-images li")).toHaveLength(4);
  expect(document.body.textContent).toContain("You can attach up to 4 images.");
  expect(button("Add another")).toBeUndefined();
  await press("Remove shot-0.png");
  expect(document.querySelectorAll(".chalk-report-images li")).toHaveLength(3);
  expect(button("Add another")).toBeDefined();
});

it("records from the call's microphone, and Send stops the take and sends the voice note", async () => {
  const hand = handRecorder();
  const reports: ProblemReport[] = [];
  mount({ recorder: hand.recorder, onReport: (report) => void reports.push(report) });
  await press("Record a voice note");
  expect(hand.calls).toEqual(["start:call-mic"]);
  expect(document.querySelector('[role="timer"]')?.textContent).toBe("0:07 / 1:30");
  expect(button("Stop and send")?.disabled).toBe(false);
  await press("Stop and send");
  expect(reports).toEqual([{ description: "", diagnostics: undefined, voiceNote: hand.note.file }]);
});

it("shows the finished note with playback and lets the person remove it to record again", async () => {
  const hand = handRecorder();
  mount({ recorder: hand.recorder });
  await press("Record a voice note");
  await press("Stop recording");
  expect(button("Play voice note")).toBeDefined();
  expect(document.querySelector('input[aria-label="Voice note position"]')).not.toBeNull();
  expect(button("Record a voice note")).toBeUndefined();
  await press("Remove voice note");
  expect(button("Record a voice note")).toBeDefined();
});

it("warns only when the call can also hear the person", async () => {
  const quiet = handRecorder();
  mount({ recorder: quiet.recorder });
  await press("Record a voice note");
  expect(document.body.textContent).not.toContain("people there can hear you");
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  const live = handRecorder();
  mount({ recorder: live.recorder, live: true });
  await press("Record a voice note");
  expect(document.body.textContent).toContain("Your mic is also on in the call, so people there can hear you.");
});

it("releases the microphone when the dialog closes mid-recording", async () => {
  const hand = handRecorder();
  const { rerender } = mount({ recorder: hand.recorder });
  await press("Record a voice note");
  rerender(false);
  expect(hand.calls.at(-1)).toBe("discard");
  expect(hand.recorder.getState().status).toBe("idle");
});

it("explains a blocked microphone and keeps the rest of the form usable", async () => {
  const hand = handRecorder();
  mount({ recorder: hand.recorder });
  act(() => hand.fail("Microphone is blocked. Allow it in your browser’s site settings, or type instead."));
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("Microphone is blocked");
  expect(button("Record a voice note")).toBeDefined();
  await press("Type instead");
  expect(document.activeElement).toBe(document.querySelector("textarea"));
});

it("hides the mic where the browser cannot record", () => {
  mount({ recorder: null });
  expect(button("Record a voice note")).toBeUndefined();
  expect(document.querySelector("textarea")).not.toBeNull();
  expect(button("Add screenshot")).toBeDefined();
});

it("keeps a dropped screenshot inside the report instead of letting the call present it", async () => {
  mount();
  const seen: string[] = [];
  const onWindow = (event: Event) => seen.push(event.type);
  for (const type of ["dragenter", "dragover", "drop"]) window.addEventListener(type, onWindow);
  const screenshot = new File(["png"], "drop.png", { type: "image/png" });
  const popup = document.querySelector(".chalk-report-body");
  for (const type of ["dragenter", "dragover", "drop"]) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: { types: ["Files"], files: [screenshot], items: [] } });
    await act(async () => {
      popup?.dispatchEvent(event);
      await Promise.resolve();
    });
  }
  for (const type of ["dragenter", "dragover", "drop"]) window.removeEventListener(type, onWindow);
  expect(seen).toEqual([]);
  expect(document.querySelector('img[alt="Attachment 1: drop.png"]')).not.toBeNull();
});

it("leads with voice: no text box until the person asks for one or starts typing", async () => {
  const hand = handRecorder();
  mount({ recorder: hand.recorder });
  expect(document.querySelector("textarea")).toBeNull();
  expect(button("Record a voice note")).toBeDefined();
  const form = document.querySelector("form.chalk-shell-report");
  await act(async () => form?.dispatchEvent(new KeyboardEvent("keydown", { key: "T", bubbles: true, cancelable: true })));
  const box = document.querySelector("textarea");
  expect(box?.value).toBe("T");
  expect(document.activeElement).toBe(box);
});

it("sends a voice note with a typed note added after it", async () => {
  const hand = handRecorder();
  const reports: ProblemReport[] = [];
  mount({ recorder: hand.recorder, onReport: (report) => void reports.push(report) });
  await press("Record a voice note");
  await press("Stop recording");
  await press("Add a note");
  const box = document.querySelector("textarea");
  expect(box?.placeholder).toBe("Anything to add?");
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    setter?.call(box, "Only on the iPad");
    box?.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await press("Send report");
  expect(reports).toEqual([{ description: "Only on the iPad", diagnostics: undefined, voiceNote: hand.note.file }]);
});
