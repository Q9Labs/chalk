/* @vitest-environment jsdom */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createCallStateClient, liveSnapshot } from "../../call-states/fixtures";
import { LiveCaptions } from "./LiveCaptions";

let root: Root;
let page: HTMLElement;
let send: (update: object) => void;
const requests: string[] = [];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  requests.length = 0;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    requests.push(url);
    const body = new ReadableStream({
      start(controller) {
        send = (update) => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(update)}\n\n`));
        init.signal?.addEventListener("abort", () => controller.error(init.signal?.reason));
      },
    });
    return new Response(body);
  });
  page = document.body.appendChild(document.createElement("div"));
  root = createRoot(page);
  const client = createCallStateClient(liveSnapshot({ self: { camera: false }, others: [{ id: "teacher", name: "Amina", camera: false }] }));
  act(() => root.render(<LiveCaptions apiBaseUrl="https://api.chalk.test" mediaProof={() => "proof"} client={client} />));
});

afterEach(() => {
  act(() => root.unmount());
  page.remove();
  vi.unstubAllGlobals();
});

async function choose(language: string) {
  const select = page.querySelector("select");
  if (!select) throw new Error("The caption language menu is missing");
  await act(async () => {
    select.value = language;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

const shown = () => page.querySelector("[role=log]")?.textContent;

async function see(update: object, text: string) {
  send(update);
  await vi.waitFor(async () => {
    await act(async () => undefined);
    expect(shown()).toBe(text);
  });
}

it("asks for nothing until the viewer picks a language, then names who speaks", async () => {
  expect(requests).toEqual([]);
  await choose("ur");
  expect(requests).toEqual(["https://api.chalk.test/v1/live-captions?language=ur"]);
  await see({ lines: [{ id: "1", participant_id: "teacher", text: "صبح بخیر", final: true }] }, "Aminaصبح بخیر");
});

it("tells the viewer when the provider refuses, and clears it when captions are turned off", async () => {
  await choose("original");
  await see({ unavailable: true }, "Captions aren’t available right now. The call isn’t affected.");
  await choose("off");
  expect(shown()).toBe("");
});
