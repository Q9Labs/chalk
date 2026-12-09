// @localOnly -- reads the seed token from .private/chalk-dev/seed.json unless CHALK_API_LOCAL_SYSTEM_TOKEN is set; it needs the local dev stack.
// fallow-ignore-file complexity -- one end-to-end journey; an Agent and three people act in order across one call, so splitting it would hide the flow it proves.
import { expect } from "e2e";
import { test } from "@e2e-dev/web";
import { chromium, type BrowserContext, type Page } from "playwright";
import { execFile } from "node:child_process";
import { readFile, mkdir } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { promisify } from "node:util";
import ports from "../scripts/dev/ports.json";
import { webMediaFixture } from "../scripts/web-proof/media.mjs";
import { createBrowserWebSocketFactory, createV1SyncClient, InMemoryV1PendingTargetStore, syncClientAgentTools, type AgentTools } from "../sdks/typescript/client/dist/index.js";
import { createChalkServerClient } from "../sdks/typescript/client/dist/server/index.js";

const execFileAsync = promisify(execFile);
const webUrl = process.env.CHALK_PROOF_WEB_URL ?? `http://localhost:${ports.web}`;
const apiOrigin = process.env.CHALK_E2E_API_ORIGIN ?? `http://localhost:${ports.api}`;
const syncUrl = process.env.CHALK_E2E_SYNC_URL ?? `ws://localhost:${ports.sync}/v1/sync`;
const database = process.env.CHALK_DATABASE_URL ?? `postgres://postgres:postgres@127.0.0.1:${ports.postgres}/chalk_dev?sslmode=disable`;
const screenshots = process.env.CHALK_E2E_SCREENSHOTS ?? ".private/web-proof/agent-cards";
const run = crypto.randomUUID().slice(0, 6);
const names = { host: `Nora ${run}`, guest: `Malik ${run}`, late: `Lena ${run}` };

async function sql(query: string): Promise<string> {
  const { stdout } = await execFileAsync("psql", [database, "-v", "ON_ERROR_STOP=1", "-qAtc", query]);
  return stdout.trim();
}

async function systemToken(): Promise<string> {
  if (process.env.CHALK_API_LOCAL_SYSTEM_TOKEN) return process.env.CHALK_API_LOCAL_SYSTEM_TOKEN;
  const seed: { readonly systemToken: string } = JSON.parse(await readFile(".private/chalk-dev/seed.json", "utf8"));
  return seed.systemToken;
}

async function join(context: BrowserContext, url: string, name: string, { alone = false } = {}): Promise<Page> {
  const page = await context.newPage();
  await page.goto(url);
  await page.getByLabel("Your name", { exact: true }).fill(name);
  await page.getByRole("button", { name: "Join call", exact: true }).click();
  await page.getByRole("button", { name: `Video tile for ${name}`, exact: true }).waitFor();
  // A host alone at go-live always gets the Call details menu opened for them, and it can open after the own tile does.
  if (alone) await page.getByRole("dialog", { name: "Call details", exact: true }).waitFor();
  await closeDetails(page);
  return page;
}

async function closeDetails(page: Page): Promise<void> {
  const details = page.getByRole("dialog", { name: "Call details", exact: true });
  if (await details.isVisible()) await details.getByRole("button", { name: "Close", exact: true }).click();
  await details.waitFor({ state: "hidden" });
}

/** The page's own clock when the card first enters its DOM, so the measured latency excludes Playwright's polling. */
function cardAppears(page: Page, cardId: string): Promise<number> {
  return page.evaluate(
    (id) =>
      new Promise<number>((resolve) => {
        const check = () => {
          if (!document.querySelector(`[data-agent-card="${id}"]`)) return;
          observer.disconnect();
          resolve(Date.now());
        };
        const observer = new MutationObserver(check);
        observer.observe(document.body, { childList: true, subtree: true });
        check();
      }),
    cardId,
  );
}

/**
 * The Agent worker: admitted as an Agent with a backend credential, holding only a Sync connection (no browser, no media),
 * and serving the card tools over HTTP the way a managed voice agent such as Ultravox or Cartesia calls them.
 */
async function startAgentWorker(hostName: string) {
  const [tenantId, spaceId, episodeId] = (await sql(`select tenant_id, space_id, episode_id from participants where name = '${hostName}' and status = 'active' order by created_at desc limit 1`)).split("|");
  if (!tenantId || !spaceId || !episodeId) throw new Error(`No live call for ${hostName}`);
  // Only a backend credential may admit an Agent. A worker holds a Tenant API key, so the test mints one as the operator would.
  const operator = createChalkServerClient({ apiKey: await systemToken(), tenantId, apiBaseURL: apiOrigin });
  const key = await operator.apiKeys.create({ name: `Agent cards e2e ${run}`, scopes: ["spaces:read", "episodes:read", "episodes:write"], expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
  const chalk = createChalkServerClient({ apiKey: key.secret, tenantId, apiBaseURL: apiOrigin });
  const seat = await chalk.participants.admit(spaceId, episodeId, { name: "Notes agent", role: "collaborator", identityKind: "agent", identityExternalId: `agent-cards-e2e-${run}`, admission: "direct" }, { idempotencyKey: crypto.randomUUID() });
  const sync = createV1SyncClient({
    url: syncUrl,
    token: async () => (await chalk.participants.issueSyncToken(spaceId, episodeId, seat.participant.id)).sync_token,
    webSocket: createBrowserWebSocketFactory(),
    pendingStore: new InMemoryV1PendingTargetStore(),
    lifecycle: { subscribe: (listener) => (listener("active"), listener("online"), () => undefined) },
    page: null,
  });
  await sync.start();
  await expect.poll(() => sync.agents.getSnapshot().status, { timeout: 15_000 }).toBe("ready");
  await expect.poll(() => sync.getSnapshot().connection.phase, { timeout: 15_000 }).toBe("live");
  const tools = syncClientAgentTools(sync);
  const server = await serveTools(tools);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("tool server has no port");
  const call = async <Result = unknown>(name: string, args: Record<string, unknown> = {}): Promise<ToolReply<Result>> => {
    const response = await fetch(`http://127.0.0.1:${address.port}/tools/${name}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(args) });
    return response.json();
  };
  return { call, tenantId, spaceId, episodeId, chalk, stop: () => (sync.stop(), new Promise<void>((resolve) => server.close(() => resolve()))) };
}

type ToolReply<Result> = { readonly ok: boolean; readonly result: Result; readonly error?: string };
type Person = { readonly participant_id: string; readonly name: string };
type Answers = { readonly totals: readonly string[] };
type PrivateMessage = { readonly text: string };

/** The HTTP surface a managed agent's tool definitions point at: POST /tools/<name> with the JSON arguments. */
function serveTools(tools: AgentTools): Promise<Server> {
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const name = request.url?.replace(/^\/tools\//u, "") ?? "";
    const result = await tools.call(name, body ? JSON.parse(body) : {});
    response.writeHead(result.ok ? 200 : 422, { "content-type": "application/json" }).end(JSON.stringify(result));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

type Box = { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
const overlaps = (a: Box, b: Box) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

async function expectCardsClear(page: Page): Promise<void> {
  const stack = await page.getByRole("region", { name: "From AI participants" }).boundingBox();
  if (!stack) throw new Error("The cards are not on screen");
  const covered = [...(await page.getByRole("button", { name: /^Video tile for / }).all()), ...(await page.locator('[data-part="dock-region"] button').all())];
  for (const element of covered) {
    const box = await element.boundingBox();
    if (box && box.width > 0 && box.height > 0 && overlaps(stack, box)) throw new Error(`The cards cover ${(await element.getAttribute("aria-label")) ?? (await element.textContent()) ?? "a control"}`);
  }
}

const card = (page: Page, title: string) => page.getByRole("article", { name: `Card from Notes agent: ${title}` });

test("an Agent shows cards, reads answers and messages one person privately", async () => {
  const browser = await chromium.launch();
  const person = async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await context.addInitScript(webMediaFixture(1, { permission: "granted" }));
    return context;
  };
  await mkdir(screenshots, { recursive: true });
  let agent: Awaited<ReturnType<typeof startAgentWorker>> | undefined;
  try {
    const host = await join(await person(), new URL("/space/", webUrl).href, names.host, { alone: true });
    const guest = await join(await person(), host.url(), names.guest);
    const worker = await startAgentWorker(names.host);
    agent = worker;
    const people = await worker.call<readonly Person[]>("list_participants");
    const malik = people.result.find((person) => person.name === names.guest)?.participant_id;
    if (!malik) throw new Error(`The Agent does not see ${names.guest}`);

    // 1. A poll reaches everyone's call UI within a second of the Agent's tool call.
    const seen = Promise.all([host, guest].map((page) => cardAppears(page, "lunch")));
    const shown = Date.now();
    expect(await worker.call("show_card", { card_id: "lunch", title: "Lunch", text: "Pick one; I'll book it.", ask: { kind: "choice", label: "Where should we eat?", options: ["Pizza", "Sushi", "Salad"] } })).toMatchObject({ ok: true });
    const latencies = (await seen).map((at) => at - shown);
    console.log(`card visible after ${latencies.join(" ms, ")} ms`);
    for (const latency of latencies) expect(latency).toBeLessThan(1_000);
    await host.waitForTimeout(600);
    await host.screenshot({ path: `${screenshots}/1-poll-open.png` });

    // 2. Each answer reaches the Agent; people see only their own answer until the Agent closes the poll with totals.
    await card(host, "Lunch").getByRole("radio", { name: "Pizza" }).click();
    await card(host, "Lunch").getByRole("button", { name: "Send" }).click();
    await card(guest, "Lunch").getByRole("radio", { name: "Sushi" }).click();
    await card(guest, "Lunch").getByRole("button", { name: "Send" }).click();
    await card(host, "Lunch").getByText("You answered: Pizza").waitFor();
    await card(guest, "Lunch").getByText("You answered: Sushi").waitFor();
    await expect.poll(async () => (await worker.call<Answers>("card_answers", { card_id: "lunch" })).result.totals, { timeout: 5_000 }).toEqual(["Pizza: 1", "Sushi: 1", "Salad: 0"]);
    expect(await card(guest, "Lunch").getByText("Pizza: 1").count()).toBe(0);
    await guest.screenshot({ path: `${screenshots}/2-poll-answered.png` });
    expect(await worker.call("close_card", { card_id: "lunch" })).toMatchObject({ ok: true });
    for (const page of [host, guest]) await card(page, "Lunch").getByText("Pizza: 1").waitFor();
    await host.screenshot({ path: `${screenshots}/3-poll-results.png` });

    // 3. A private message shows only to its recipient: not to the host, not in shared chat, exports or webhooks.
    const secret = `Your seat code is ${run}-7731`;
    expect(await worker.call("send_private_message", { participant_id: malik, text: secret })).toMatchObject({ ok: true });
    const conversation = guest.getByRole("article", { name: "Private messages with Notes agent" });
    await conversation.getByText(secret).waitFor();
    await conversation.getByText("Only you can see this").waitFor();
    await guest.screenshot({ path: `${screenshots}/4-private-message.png` });
    await conversation.getByLabel("Reply privately to Notes agent").fill("Thanks, got it");
    await conversation.getByRole("button", { name: "Send" }).click();
    await expect.poll(async () => (await worker.call<readonly PrivateMessage[]>("private_messages")).result.map((message) => message.text), { timeout: 5_000 }).toEqual([secret, "Thanks, got it"]);
    await host.waitForTimeout(500);
    expect(await host.getByText(secret).count()).toBe(0);
    expect(await host.getByRole("article", { name: /^Private messages/ }).count()).toBe(0);
    await host.screenshot({ path: `${screenshots}/5-host-without-private-message.png` });
    expect(await sql(`select count(*) from sync_chat_messages where position('${run}-7731' in message_text) > 0`)).toBe("0");
    expect(await sql(`select count(*) from webhook_events where position(convert_to('${run}-7731', 'UTF8') in coalesce(body, ''::bytea)) > 0`)).toBe("0");
    const exported = await worker.chalk.chat.listMessages(worker.spaceId, worker.episodeId, { pageSize: 100 });
    expect(JSON.stringify(exported)).not.toContain(`${run}-7731`);

    // 4. Someone who joins late sees the cards that are still open.
    expect(await worker.call("show_card", { card_id: "agenda", title: "Agenda", list: ["Launch date", "Pricing", "Hiring"] })).toMatchObject({ ok: true });
    const late = await join(await person(), host.url(), names.late);
    await card(late, "Agenda").getByText("Pricing").waitFor({ timeout: 10_000 });
    await closeDetails(late);
    await late.waitForTimeout(600);
    await late.screenshot({ path: `${screenshots}/6-late-joiner.png` });

    // 5. Cards take their own room on every width: they never cover a tile, its name, the filmstrip or the call controls.
    for (const [shot, viewport] of [
      ["7-phone-placement", { width: 390, height: 844 }],
      ["8-tablet-placement", { width: 820, height: 1180 }],
      ["9-desktop-placement", { width: 1440, height: 900 }],
    ] as const) {
      await guest.setViewportSize(viewport);
      await guest.waitForTimeout(500);
      await expectCardsClear(guest);
      await guest.screenshot({ path: `${screenshots}/${shot}.png` });
    }
  } finally {
    await agent?.stop();
    await browser.close();
    if (agent) await endCall(agent);
  }
});

/** Ends the call so its media leaves the local SFU before the next e2e test starts one. */
async function endCall({ chalk, spaceId, episodeId }: Awaited<ReturnType<typeof startAgentWorker>>) {
  await chalk.episodes.end(spaceId, episodeId, { idempotencyKey: crypto.randomUUID() });
  await expect.poll(async () => (await chalk.episodes.get(spaceId, episodeId)).status, { timeout: 30_000 }).toBe("ended");
}
