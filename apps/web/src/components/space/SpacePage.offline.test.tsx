/* @vitest-environment jsdom */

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
const credential = (audience: string) => ["{}", JSON.stringify({ aud: audience, exp: 4_102_444_800, iat: 1 }), ""].map((part) => btoa(part)).join(".");
const subject = { tenant_id: "11111111-1111-4111-8111-111111111111", space_id: "22222222-2222-4222-8222-222222222222", episode_id: "33333333-3333-4333-8333-333333333333", participant_id: "44444444-4444-4444-8444-444444444444", participant_generation: 1 };
const expires_at = "2100-01-01T00:00:00Z";
const access = { subject, sync: { token: credential("chalk-sync"), expires_at }, media: { token: credential("chalk-media"), expires_at, provider: "chalk_sfu", client_payload: { connectionId: "connection-1", iceServers: [], episodeRef: "episode-1", capabilities: {} } } };
const pending = { state: "pending", arrival_handle: "knock", identity: "guest", retry_after: 0, space: { name: "Design Lab", slug: "design-lab", admission_mode: "approval" } };
let view: ReturnType<typeof createRoot> | undefined;
let online = true;
let requests: string[] = [];
let keys: (string | null)[] = [];
/** The network goes away with the next answer to a request to join, which then is lost, or right behind it. */
let networkGoes: "with the answer" | "behind the answer" | undefined;
let arrival: object = pending;
let passExpired = false;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "AudioContext",
    class {
      readonly state = "running";
      close() {
        return Promise.resolve();
      }
    },
  );
  vi.spyOn(navigator, "onLine", "get").mockImplementation(() => online);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const { method, url, headers } = new Request(new URL(String(input instanceof Request ? input.url : input), window.location.href), init);
    if (!online) throw new TypeError("Failed to fetch");
    const path = new URL(url).pathname;
    if (path === "/v1/public/space-invite-arrivals") {
      requests.push("arrive");
      keys.push(headers.get("Idempotency-Key"));
      const goes = networkGoes;
      networkGoes = undefined;
      if (goes) {
        online = false;
        window.dispatchEvent(new Event("offline"));
      }
      if (goes === "with the answer") throw new TypeError("Failed to fetch");
    } else if (path.endsWith("/access-grants")) {
      requests.push("return");
      return passExpired ? Response.json({ error: { code: "access.media_proof_expired", message: "Media proof expired" } }, { status: 409 }) : Response.json(access, { status: 201 });
    } else if (path === "/v1/public/space-invite-arrival" && method === "DELETE") {
      requests.push("leave");
      return new Response(null, { status: 204 });
    } else if (path === "/v1/public/space-invite-arrival" && method === "GET") requests.push("status");
    else if (path !== "/v1/public/space-invite-arrival") return Response.json({ error: { code: "auth.unauthorized", message: "Sign in required" } }, { status: 401 });
    return Response.json(arrival, { status: path.endsWith("s") ? 201 : 200 });
  });
  online = true;
  networkGoes = undefined;
  arrival = pending;
  passExpired = false;
  requests = [];
  keys = [];
  sessionStorage.clear();
  localStorage.clear();
  localStorage.setItem("chalk.display-name", "Ada");
  window.history.replaceState({}, "", "/space/design-lab#spaceInviteToken=cspi1.fixture"); // gitleaks:allow - inert invite fixture, not a credential
});
afterEach(async () => {
  await network(true);
  await act(async () => view?.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function network(next: boolean) {
  online = next;
  await act(async () => void window.dispatchEvent(new Event(next ? "online" : "offline")));
}
async function open() {
  const root = createRootRoute({
    component: () => (
      <ThemeProvider>
        <SpacePage slug="design-lab" />
      </ThemeProvider>
    ),
  });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [window.location.pathname + window.location.hash] }) });
  view = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => view?.render(<RouterProvider router={router} />));
}
const join = () => act(async () => [...document.querySelectorAll("button")].find((button) => button.textContent === "Join call")?.click());
const shows = (text: string) =>
  vi.waitFor(async () => {
    await act(async () => undefined);
    expect(document.body.textContent).toContain(text);
  });

it("says a guest who presses Join without a network is offline, and joins by itself once it is back", async () => {
  await open();
  await network(false);
  await join();
  await shows("You’re offline");
  expect(requests).toEqual([]);

  await network(true);
  await shows("Asking to join");
  expect(document.body.textContent).not.toContain("You’re offline");
  expect(requests.filter((request) => request === "arrive")).toHaveLength(1);
});

it("keeps the request to join of a guest whose network drops while the host decides", async () => {
  await open();
  await join();
  await shows("Asking to join");
  await network(false);
  await shows("You’re offline");

  const asked = requests.length;
  await network(true);
  await shows("Asking to join");
  await vi.waitFor(() => expect(requests.length).toBeGreaterThan(asked), { timeout: 5000 });
  expect(requests.filter((request) => request === "arrive")).toHaveLength(1);
});

it("asks the host once when the answer to the first request got lost with the network", async () => {
  networkGoes = "with the answer";
  await open();
  await join();
  await shows("You’re offline");

  await network(true);
  await shows("Asking to join");
  expect(keys).toHaveLength(2);
  expect(keys[0]).toBeTruthy();
  expect(keys[1]).toBe(keys[0]);
});

it.each([
  { pass: "still valid", expired: false, then: ["arrive", "return"] },
  { pass: "expired meanwhile", expired: true, then: ["arrive", "return", "leave", "arrive"] },
])(
  "goes back in with the host's yes when the network was lost before the call opened, and asks again only without a valid pass: $pass",
  async ({ expired, then }) => {
    arrival = { ...pending, state: "admitted", access };
    passExpired = expired;
    networkGoes = "behind the answer";
    const seen: string[] = [];
    const watch = new MutationObserver(() => void seen.push(document.body.textContent));
    watch.observe(document.body, { childList: true, subtree: true });
    await open();
    await join();
    // The call names the Space until its attempt to connect ends, which is at once in a browser without media.
    await vi.waitFor(
      async () => {
        await act(async () => undefined);
        expect(seen.some((text) => text.includes("Design Lab"))).toBe(true);
        expect(document.body.textContent).toMatch(/^You’re offline/);
      },
      { timeout: 20_000 },
    );
    watch.disconnect();

    await network(true);
    await vi.waitFor(() => expect(requests.slice(0, then.length)).toEqual(then), { timeout: 5000 });
  },
  30_000,
);

it("goes back into the call after a reload without a network, once it is back", async () => {
  arrival = { ...pending, state: "admitted", arrival_handle: "before-reload" };
  writeReloadRejoin(sessionStorage, { space: "design-lab", episodeId: subject.episode_id, participantId: subject.participant_id, participantGeneration: 1, arrivalHandle: "before-reload", mediaProof: "proof", displayName: "Ada", microphone: false, camera: false });
  online = false;
  await open();
  await shows("You’re offline");
  expect(sessionStorage.getItem("chalk.reload-rejoin")).not.toBeNull();

  await network(true);
  await vi.waitFor(() => expect(requests).toContain("return"), { timeout: 5000 });
  expect(requests.slice(0, 2)).toEqual(["status", "return"]);
});
