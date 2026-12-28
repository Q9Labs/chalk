import { afterEach, expect, it, vi } from "vitest";
import { Effect, Schema } from "effect";
import { createChalkEffectClient, TenantIdSchema } from "@q9labsai/chalk-client/effect";
import { accountMutation, accountPage, callName } from "./account";
import { configuration } from "./config";
import type { Engine } from "./engine";
import type { Identity } from "./identity";

afterEach(() => vi.restoreAllMocks());

const env = configuration({
  CHALK_ENVIRONMENT: "test",
  CHALK_API_ORIGIN: "https://engine.example.test",
  DASHBOARD_ORIGIN: "https://dashboard.example.test",
  GOOGLE_CLIENT_ID: "google",
  GOOGLE_CLIENT_SECRET: "secret",
  APPLE_SERVICES_ID: "apple",
  APPLE_TEAM_ID: "team",
  APPLE_KEY_ID: "key",
  APPLE_PRIVATE_KEY: "key",
  SESSION_SECRET: "a-session-secret-with-at-least-32-characters",
  DASHBOARD_SERVICE_TOKEN: "service",
  DASHBOARD_IDENTITY_PROVIDER: "fixture",
});
const tenantId = Schema.decodeUnknownSync(TenantIdSchema)("11111111-1111-4111-8111-111111111111");
const person: Identity = { provider: "google", userId: "owner", sessionId: "session", name: "Syed Hasan Shoaib", email: "owner@example.test", avatarUrl: null, expiresAt: Date.now() + 60000 };
const tenant = (name: string) => ({
  id: tenantId,
  name,
  external_id: "google:test:owner",
  cors_allowed_origins: [],
  default_media_plane: null,
  logo_key: null,
  website: null,
  media_plane_provider_config: null,
  storage_provider_config: null,
  provider_policy_version: "v1",
  recording_render_mode: "on_demand",
  recording_chat: "shown",
  recording_retention_seconds: 0,
  transcript_language: "auto",
  transcript_retention_seconds: 0,
  transcription_ceiling: "off",
  transcription_default_mode: "off",
  transcription_source_window_seconds: 0,
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T00:00:00Z",
});

/** An engine holding one Tenant, and every PATCH body it received. */
async function engine(name: string): Promise<{ engine: Engine; patches: unknown[] }> {
  let current = name;
  const patches: unknown[] = [];
  const api = await Effect.runPromise(
    createChalkEffectClient({
      baseUrl: env.CHALK_API_ORIGIN,
      fetch: async (input, init) => {
        const request = new Request(input, init);
        if (request.method === "PATCH") {
          const body = (await request.json()) as { name: string };
          patches.push(body);
          current = body.name;
        }
        return Response.json(tenant(current));
      },
    }),
  );
  return { engine: { api, tenantId, dashboardOrigin: env.DASHBOARD_ORIGIN, mcpUrl: "https://engine.example.test/mcp" }, patches };
}

/** The request a browser sends next, carrying the cookies `response` set. */
function next(response?: Response): Request {
  const cookies = response?.headers.getSetCookie().map((value) => value.split(";")[0]) ?? [];
  return new Request(env.DASHBOARD_ORIGIN, { headers: { Cookie: cookies.join("; ") } });
}

it("renames the workspace and keeps the chosen call name for later joins", async () => {
  const { engine: chalk, patches } = await engine("Syed Hasan Shoaib");
  expect(await accountPage(chalk, next(), env, person)).toEqual({ workspaceName: "Syed Hasan Shoaib", callName: "Syed Hasan Shoaib", signInName: "Syed Hasan Shoaib" });

  const saved = await accountMutation(chalk, next(), env, person, { action: "update-account", workspaceName: "Q9 Labs", callName: "Hasan" });
  expect(await saved.json()).toEqual({ workspaceName: "Q9 Labs", callName: "Hasan", signInName: "Syed Hasan Shoaib" });
  expect(patches).toEqual([{ name: "Q9 Labs" }]);
  expect(saved.headers.get("Set-Cookie")).toMatch(/__Host-chalk_call_name=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Secure; Max-Age=34560000/);

  // A later session on this browser, even after signing in again, joins as the chosen name.
  expect(await callName(next(saved), env, { ...person, sessionId: "another-session" })).toBe("Hasan");
  expect(await accountPage(chalk, next(saved), env, person)).toMatchObject({ workspaceName: "Q9 Labs", callName: "Hasan" });
});

it("leaves the workspace alone when its name did not change, and follows the sign-in name again when asked", async () => {
  const { engine: chalk, patches } = await engine("Q9 Labs");
  await accountMutation(chalk, next(), env, person, { action: "update-account", workspaceName: "Q9 Labs", callName: "Hasan" });
  const reset = await accountMutation(chalk, next(), env, person, { action: "update-account", callName: null });
  expect(patches).toEqual([]);
  expect(reset.headers.get("Set-Cookie")).toMatch(/__Host-chalk_call_name=; .*Max-Age=0/);
  expect(await callName(next(reset), env, person)).toBe("Syed Hasan Shoaib");
});

it("never applies one account's call name to another account on the same browser", async () => {
  const { engine: chalk } = await engine("Q9 Labs");
  const chosen = await accountMutation(chalk, next(), env, person, { action: "update-account", workspaceName: "Q9 Labs", callName: "Hasan" });
  expect(await callName(next(chosen), env, { ...person, userId: "someone-else", name: "Someone Else" })).toBe("Someone Else");
  expect(await callName(next(chosen), env, { ...person, provider: "apple" })).toBe("Syed Hasan Shoaib");
  const forged = new Request(env.DASHBOARD_ORIGIN, { headers: { Cookie: "__Host-chalk_call_name=not.sealed" } });
  expect(await callName(forged, env, person)).toBe("Syed Hasan Shoaib");
});

it("changes only the names it is sent, so a stale dialog cannot undo another save", async () => {
  const { engine: chalk, patches } = await engine("Q9 Labs");
  const chosen = await accountMutation(chalk, next(), env, person, { action: "update-account", callName: "Hasan" });
  expect(patches).toEqual([]);
  expect(await chosen.json()).toEqual({ workspaceName: "Q9 Labs", callName: "Hasan", signInName: "Syed Hasan Shoaib" });
  const renamed = await accountMutation(chalk, next(chosen), env, person, { action: "update-account", workspaceName: "Q9" });
  expect(patches).toEqual([{ name: "Q9" }]);
  expect(renamed.headers.getSetCookie().some((cookie) => cookie.includes("call_name"))).toBe(false);
  expect(await renamed.json()).toMatchObject({ workspaceName: "Q9", callName: "Hasan" });
});
