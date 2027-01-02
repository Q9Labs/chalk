/* @vitest-environment jsdom */
/// <reference types="vitest/jsdom" />

import { act } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { writeReloadRejoin } from "@q9labsai/chalk-client";
import { ThemeProvider } from "../../lib/theme-context";
import { SpacePage } from "./SpacePage";

const restoreCanvas = vi.hoisted(() => {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, "getContext");
  if (!descriptor) throw new Error("Missing canvas browser boundary");
  Object.defineProperty(HTMLCanvasElement.prototype, "getContext", { configurable: true, value: () => ({ filter: "none" }) });
  return () => Object.defineProperty(HTMLCanvasElement.prototype, "getContext", descriptor);
});
afterAll(restoreCanvas);
const marker = { space: "design-lab", episodeId: "33333333-3333-4333-8333-333333333333", participantId: "44444444-4444-4444-8444-444444444444", participantGeneration: 1, arrivalHandle: "initial-arrival", mediaProof: "stale-proof", displayName: "Ada", microphone: false, camera: false };
const freshArrival = { state: "pending", arrival_handle: "new-arrival", identity: "guest", retry_after: 60, space: { name: "Design Lab", slug: "design-lab", admission_mode: "approval" } };
const requests: string[] = [];
let view: ReturnType<typeof createRoot> | undefined;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // Vitest leaves Node's localStorage in place when it exists. Use the browser storage.
  vi.stubGlobal("localStorage", jsdom.window.localStorage);
  vi.stubGlobal(
    "AudioContext",
    class {
      readonly state = "running";
      close() {
        return Promise.resolve();
      }
    },
  );
  requests.length = 0;
  window.name = "";
  sessionStorage.clear();
  localStorage.clear();
  window.history.replaceState({}, "", "/space/design-lab#spaceInviteToken=cspi1.fixture"); // gitleaks:allow - inert invite fixture, not a credential
});
afterEach(async () => {
  await act(async () => view?.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});
async function entry(code: string, slug: string | undefined = "design-lab", status = 401, arrive = () => Response.json(freshArrival, { status: 201 })) {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (path === "/v1/public/space-invite-arrival" && request.method === "GET") {
      requests.push("restore");
      return Response.json({ ...freshArrival, state: "admitted", arrival_handle: marker.arrivalHandle });
    }
    if (path === "/v1/public/space-invite-arrival/access-grants") {
      requests.push("replace");
      expect(await request.json()).toMatchObject({ replace_media_connection: true });
      return Response.json({ error: { code, message: "Media proof was rejected" } }, { status });
    }
    if (path === "/v1/public/space-invite-arrivals") {
      requests.push("fresh");
      return arrive();
    }
    return Response.json({ error: { code: "auth.unauthorized", message: "Sign in required" } }, { status: 401 });
  });
  const root = createRootRoute({
    component: () => (
      <ThemeProvider>
        <SpacePage slug={slug} />
      </ThemeProvider>
    ),
  });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [window.location.pathname + window.location.hash] }) });
  const container = document.createElement("div");
  document.body.appendChild(container);
  view = createRoot(container);
  await act(async () => view?.render(<RouterProvider router={router} />));
}

it("joins fresh when window.open inherits a copy of the reload marker", async () => {
  localStorage.setItem("chalk.display-name", "Ada");
  localStorage.setItem("chalk.prejoin-devices", JSON.stringify({ microphone: false, camera: false }));
  writeReloadRejoin(sessionStorage, marker);
  window.name = "";
  await entry("access.media_proof_rejected");
  await expectMessage("Asking to join Design Lab");
  expect(requests).toEqual(["fresh"]);
});

it("waits for Join after the reload that followed leaving a call, even with a saved name and devices", async () => {
  localStorage.setItem("chalk.display-name", "Ada");
  localStorage.setItem("chalk.prejoin-devices", JSON.stringify({ microphone: false, camera: false }));
  window.history.replaceState({}, "", "/space/design-lab?__reload=1&__after_call=1#spaceInviteToken=cspi1.fixture"); // gitleaks:allow - inert invite fixture, not a credential
  await entry("access.media_proof_rejected");
  const button = (label: string) => [...document.querySelectorAll("button")].find((candidate) => candidate.textContent === label);
  await vi.waitFor(async () => {
    await act(async () => undefined);
    expect(button("Join call")).toBeDefined();
  });
  expect(requests).toEqual([]);
  expect(window.location.search).not.toContain("__after_call");
  await act(async () => button("Join call")?.click());
  await expectMessage("Asking to join Design Lab");
  expect(requests).toEqual(["fresh"]);
});

async function expectMessage(message: string, timeout = 1000) {
  await vi.waitFor(
    async () => {
      await act(async () => undefined);
      expect(document.body.textContent).toContain(message);
    },
    { timeout },
  );
}

it("tells a guest their call is getting ready while room for it starts, then asks the host as usual", async () => {
  localStorage.setItem("chalk.display-name", "Ada");
  localStorage.setItem("chalk.prejoin-devices", JSON.stringify({ microphone: false, camera: false }));
  let refusals = 1;
  const waitForRoom = () => Response.json({ error: { code: "media.capacity_wait", message: "Room for this call is starting" } }, { status: 503, headers: { "Retry-After": "1" } });
  await entry("access.media_proof_rejected", "design-lab", 401, () => (refusals-- > 0 ? waitForRoom() : Response.json(freshArrival, { status: 201 })));
  await expectMessage("Getting your call ready…");
  expect(document.body.textContent).toContain("This usually takes under a minute.");
  await expectMessage("Asking to join Design Lab", 3000);
  expect(requests).toEqual(["fresh", "fresh"]);
});

it("shows a guest the full-call page at once, and asks again only when they press Try again", async () => {
  localStorage.setItem("chalk.display-name", "Ada");
  localStorage.setItem("chalk.prejoin-devices", JSON.stringify({ microphone: false, camera: false }));
  let refusals = 1;
  const full = () => Response.json({ error: { code: "episode.participant_limit_reached", message: "This call is full" } }, { status: 409 });
  await entry("access.media_proof_rejected", "design-lab", 401, () => (refusals-- > 0 ? full() : Response.json(freshArrival, { status: 201 })));
  await expectMessage("This call is full");
  expect(document.body.textContent).toContain("Ask the host to make room, then try again.");
  expect(requests).toEqual(["fresh"]);
  const tryAgain = [...document.querySelectorAll("button")].find((button) => button.textContent === "Try again");
  await act(async () => tryAgain?.click());
  await expectMessage("Asking to join Design Lab", 3000);
  expect(requests).toEqual(["fresh", "fresh"]);
});

it("stops asking for room and leaves the page where it is when the guest goes back while the call gets ready", async () => {
  localStorage.setItem("chalk.display-name", "Ada");
  localStorage.setItem("chalk.prejoin-devices", JSON.stringify({ microphone: false, camera: false }));
  let refusals = 1;
  const waitForRoom = () => Response.json({ error: { code: "media.capacity_wait", message: "Room for this call is starting" } }, { status: 503, headers: { "Retry-After": "1" } });
  await entry("access.media_proof_rejected", "design-lab", 401, () => (refusals-- > 0 ? waitForRoom() : Response.json(freshArrival, { status: 201 })));
  await expectMessage("Getting your call ready…");
  const page = window.location.href;
  await act(async () => view?.unmount());
  view = undefined;
  const pastTheRetry = 1500; // the longest jittered wait for a one-second Retry-After is 1.2 s
  await new Promise((resolve) => setTimeout(resolve, pastTheRetry));
  expect(requests).toEqual(["fresh"]);
  expect(window.location.href).toBe(page);
});

function grantFixture() {
  const encode = (value: unknown) => btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
  const credential = (audience: string) => `${encode({ alg: "EdDSA" })}.${encode({ aud: audience })}.fixture`;
  const expiresAt = new Date(Date.now() + 300000).toISOString();
  return {
    subject: { tenant_id: "11111111-1111-4111-8111-111111111111", space_id: "22222222-2222-4222-8222-222222222222", episode_id: "33333333-3333-4333-8333-333333333333", participant_id: "44444444-4444-4444-8444-444444444444", participant_generation: 1 },
    sync: { token: credential("chalk-sync"), expires_at: expiresAt },
    media: { token: credential("chalk-media"), expires_at: expiresAt, provider: "chalk_sfu", client_payload: { connectionId: "connection-1", iceServers: [], episodeRef: "episode-1", capabilities: {} } },
  };
}

it("gives back an admission that finishes after Cancel and a new Join, instead of letting it replace the new attempt", async () => {
  localStorage.setItem("chalk.display-name", "Ada");
  const arrival = (handle: string, state: "pending" | "admitted", access?: unknown) => ({ ...freshArrival, state, arrival_handle: handle, retry_after: state === "pending" ? 0 : undefined, ...(access ? { access } : {}) });
  const calls: string[] = [];
  let arrivalsStarted = 0;
  let releaseOldAdmission: () => void = () => undefined;
  const oldAdmission = new Promise<void>((resolve) => {
    releaseOldAdmission = resolve;
  });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    const handle = request.headers.get("X-Chalk-Arrival-Handle");
    if (path === "/v1/public/space-invite-arrivals") {
      if (handle === "first") {
        calls.push("re-arrive first");
        await oldAdmission;
        return Response.json(arrival("first", "admitted", grantFixture()), { status: 201 });
      }
      arrivalsStarted += 1;
      calls.push(`arrive ${arrivalsStarted === 1 ? "first" : "second"}`);
      return Response.json(arrival(arrivalsStarted === 1 ? "first" : "second", "pending"), { status: 201 });
    }
    if (path === "/v1/public/space-invite-arrival" && request.method === "GET") {
      calls.push(`status ${handle}`);
      return Response.json(arrival(handle ?? "", "admitted")); // admitted without access: the entrance asks again for it
    }
    if (path === "/v1/public/space-invite-arrival" && request.method === "DELETE") {
      calls.push(`leave ${handle}`);
      return new Response(null, { status: 204 });
    }
    return Response.json({ error: { code: "auth.unauthorized", message: "Sign in required" } }, { status: 401 });
  });
  const root = createRootRoute({
    component: () => (
      <ThemeProvider>
        <SpacePage slug="design-lab" />
      </ThemeProvider>
    ),
  });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [window.location.pathname + window.location.hash] }) });
  const container = document.createElement("div");
  document.body.appendChild(container);
  view = createRoot(container);
  await act(async () => view?.render(<RouterProvider router={router} />));
  const button = (label: string) => [...document.querySelectorAll("button")].find((candidate) => candidate.textContent === label);

  await act(async () => button("Join call")?.click());
  await vi.waitFor(() => expect(calls).toContain("re-arrive first")); // the old admission is now held
  await act(async () => button("Cancel")?.click());
  await vi.waitFor(() => expect(calls).toContain("leave first"));
  await vi.waitFor(async () => {
    await act(async () => undefined);
    expect(button("Join call")).toBeDefined();
  });
  await act(async () => button("Join call")?.click());
  await vi.waitFor(() => expect(calls).toContain("arrive second"));
  await expectMessage("Asking to join");

  releaseOldAdmission();
  await vi.waitFor(() => expect(calls.filter((call) => call === "leave first")).toHaveLength(2)); // the stale admission was given back
  await act(async () => undefined);
  expect(document.body.textContent).toContain("Asking to join");
  expect(calls).not.toContain("leave second");
});

it("joins fresh when session storage is denied", async () => {
  localStorage.setItem("chalk.display-name", "Ada");
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    get: () => {
      throw new DOMException("denied", "SecurityError");
    },
  });
  try {
    await entry("access.media_proof_rejected");
    const join = [...document.querySelectorAll("button")].find((button) => button.textContent === "Join call");

    await act(async () => join?.click());

    await vi.waitFor(() => expect(requests).toContain("fresh"));
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "sessionStorage", descriptor);
  }
});
