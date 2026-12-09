/* @vitest-environment jsdom */
/// <reference types="vitest/jsdom" />

import { isRedirect } from "@tanstack/react-router";
import { afterEach, expect, it, vi } from "vitest";
import { Route } from "../routes/_space.space.index";
import { SIGNED_IN_COOKIE } from "./signed-in-hint";

const callId = "22222222-2222-4222-8222-222222222222";
const session = { csrfToken: "csrf", profile: { id: "p1", name: "Syed Hasan Shoaib", email: "hasan@example.test", avatarUrl: null } };
const call = { id: callId, name: "New call", archived: false, admission: "knock", createdAt: "2026-12-09T10:00:00Z", slug: `call-${callId}` };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** The dashboard server, faked at the network edge: the session answers `sessionStatus`, and every request that left the page is recorded. */
function server(sessionStatus: number) {
  const sent: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    sent.push(`${init?.method ?? "GET"} ${url}`);
    if (url === "/auth/session") return json(sessionStatus, sessionStatus === 200 ? session : { error: { code: sessionStatus === 401 ? "sign_in_required" : "service_unavailable" } });
    if (url === "/dashboard-api/home") return json(200, { call });
    return json(404, { error: { code: "route_not_found" } });
  });
  return sent;
}
const startFromSite = () => (Route.options.beforeLoad as () => Promise<unknown>)();
const setHint = (on: boolean) => {
  document.cookie = on ? `${SIGNED_IN_COOKIE}=1; Path=/` : `${SIGNED_IN_COOKIE}=; Path=/; Max-Age=0`;
};

afterEach(() => {
  vi.unstubAllGlobals();
  setHint(false);
});

it("starts a call in the signed-in person's own account even when this browser lost the signed-in hint", async () => {
  const sent = server(200);
  setHint(false);
  const thrown = await startFromSite().catch((error: unknown) => error);
  expect(isRedirect(thrown)).toBe(true);
  expect(thrown).toMatchObject({ options: { to: "/dashboard/call/$spaceId/join", params: { spaceId: callId } } });
  expect(sent).toEqual(["GET /auth/session", "POST /dashboard-api/home"]);
});

it("gives a signed-out visitor the anonymous entrance and drops a stale hint", async () => {
  const sent = server(401);
  setHint(true);
  await expect(startFromSite()).resolves.toBeUndefined();
  expect(document.cookie).not.toContain(`${SIGNED_IN_COOKIE}=1`);
  expect(sent).toEqual(["GET /auth/session"]);
});

it("keeps anonymous visitors on the entrance when the session check fails, but shows a signed-in person the failure", async () => {
  const sent = server(503);
  setHint(false);
  await expect(startFromSite()).resolves.toBeUndefined();
  setHint(true);
  await expect(startFromSite()).rejects.toMatchObject({ status: 503 });
  expect(sent).toEqual(["GET /auth/session", "GET /auth/session"]);
});
