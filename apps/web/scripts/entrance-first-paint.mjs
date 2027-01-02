import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { serveBuild } from "./call-performance-server.mjs";

const FRAME = "#chalk-entrance-frame";
const FIELD = "#join-display-name";
const INVITE = "/abacus-able-accent-acorn";
const OWN_CALL = "00000000-0000-4000-8000-000000000001";
const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 };
const NOT_A_CALL = "/foo-bar-baz";
const DESKTOP = { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 };

/** Checks the built site's call entrance: it shows before the app's code arrives, and the app takes over without a visible change. */
export async function checkEntranceFirstPaint({ browser, web }) {
  const directory = resolve(web, "dist/client");
  const server = await serveBuild(directory, await rewrites(directory));
  const site = { browser, origin: `http://127.0.0.1:${server.address().port}` };
  try {
    for (const theme of ["dark", "light"]) {
      for (const [size, device] of Object.entries({ phone: PHONE, desktop: DESKTOP })) await showsTheEntranceBeforeTheApp(site, { theme, size, device });
    }
    await asksForTheSessionOnce(site);
    await sendsSignedInPeopleOnWithoutTheGuestEntrance(site, { hint: true });
    await sendsSignedInPeopleOnWithoutTheGuestEntrance(site, { hint: false });
    await keepsWhatTheVisitorTyped(site);
    await clearsTheFrameForAnAddressWithNoCall(site);
    await saysWhenTheAppCannotLoad(site);
  } finally {
    await new Promise((done) => server.close(done));
  }
}

/** The page Cloudflare serves for an address that is no file, from the site's own rewrite rules. */
async function rewrites(directory) {
  const lines = (await readFile(resolve(directory, "_redirects"), "utf8")).split("\n").map((line) => line.trim().split(/\s+/));
  const rules = lines.filter(([from, , status]) => from && status === "200").map(([from, to]) => [new RegExp(`^${from.replaceAll("*", ".*").replaceAll(/:[a-z]+/g, "[^/]+")}$`), `${to.slice(1)}index.html`]);
  return (pathname) => rules.find(([from]) => from.test(pathname))?.[1] ?? "404.html";
}

/** Opens a page whose API answers as told and whose app code can be held back. */
async function open({ browser, origin }, path, { device = PHONE, cookies = {}, session = 401, app = "loads", init } = {}) {
  const context = await browser.newContext({ ...device, serviceWorkers: "block" });
  await context.addCookies(Object.entries(cookies).map(([name, value]) => ({ name, value, url: origin })));
  const page = await context.newPage();
  const seen = { sessions: 0, errors: [] };
  page.on("pageerror", (error) => seen.errors.push(error.message));
  let release;
  const held = new Promise((done) => (release = done));
  await page.route(/\/assets\/[^/]+\.(js|css)$/, async (route) => {
    if (app === "fails") return route.abort();
    if (app === "waits") await held;
    return route.continue();
  });
  await page.route(/\/(auth|dashboard-api|v1)\//, async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/auth/session") {
      seen.sessions += 1;
      return route.fulfill({ status: session, json: session === 200 ? { csrfToken: "csrf", profile: { id: "p1", name: "Grace", callName: "Grace", email: "grace@example.test", avatarUrl: null } } : { error: { code: "sign_in_required" } } });
    }
    if (pathname === "/dashboard-api/home" && session === 200) return route.fulfill({ json: { call: { id: OWN_CALL, name: "New call", archived: false, admission: "knock", createdAt: "2026-12-09T10:00:00Z", slug: "call-1" } } });
    return route.fulfill({ status: 404, json: { error: { code: "not_found" } } });
  });
  if (init) await page.addInitScript(init);
  await page.goto(`${origin}${path}`, { waitUntil: "commit" });
  return { page, seen, release, close: () => context.close() };
}

// Holds the entrance at its first screen: the next one depends on what the browser says about the camera.
const holdPermissions = () => Object.defineProperty(navigator.permissions, "query", { value: () => new Promise(() => undefined) });

async function showsTheEntranceBeforeTheApp(site, { theme, size, device }) {
  for (const path of ["/space/", INVITE]) {
    const entrance = await open(site, path, { device, cookies: { chalk_theme: theme }, app: "waits", init: holdPermissions });
    const { page } = entrance;
    const shot = () => page.screenshot({ animations: "disabled", caret: "hide" });
    const where = `${path} on a ${size} in ${theme} mode`;
    // The site's stylesheet is held back too, so the frame has to look finished by itself.
    await page
      .locator(FRAME)
      .waitFor({ timeout: 5_000 })
      .catch(() => undefined);
    await page.evaluate(() => document.fonts.ready);
    const text = await page.evaluate(() => document.body?.innerText ?? "");
    for (const words of ["Join the call", "Your name", "Join call"]) assert.ok(text.includes(words), `${where} shows nothing before the app loads: expected "${words}", got ${JSON.stringify(text)}`);
    const before = await shot();
    entrance.release();
    await page.locator(FRAME).waitFor({ state: "detached" });
    assert.ok(before.equals(await shot()), `${where}: the app's first screen differs from the frame it replaced`);
    assert.deepEqual(entrance.seen.errors, [], where);
    await entrance.close();
  }
}

async function asksForTheSessionOnce(site) {
  const { page, seen, close } = await open(site, "/space/");
  await page.locator(FRAME).waitFor({ state: "detached" });
  await page.locator(FIELD).waitFor();
  await page.waitForLoadState("networkidle");
  assert.equal(seen.sessions, 1, "the start page asked who is signed in more than once");
  await close();
}

// Notes every guest name field that enters the page, and whether the app or the frame drew it.
const watchForGuestEntrance = () => {
  window.guestEntrances = [];
  new MutationObserver(() => {
    const field = document.querySelector("#join-display-name");
    if (field) window.guestEntrances.push(field.closest("#chalk-entrance-frame") ? "frame" : "app");
  }).observe(document, { childList: true, subtree: true });
};

async function sendsSignedInPeopleOnWithoutTheGuestEntrance(site, { hint }) {
  const entrance = await open(site, "/space/", { session: 200, cookies: hint ? { chalk_signed_in: "1" } : {}, app: "waits", init: watchForGuestEntrance });
  const { page, seen } = entrance;
  // Without the hint only the server knows, and it answers before the app has loaded.
  await page.locator(FRAME).waitFor({ state: "detached" });
  entrance.release();
  await page.waitForURL(`**/dashboard/call/${OWN_CALL}/join`);
  const drawn = await page.evaluate(() => window.guestEntrances);
  assert.ok(!drawn.includes("app"), "the app drew the guest entrance for a signed-in person");
  if (hint) assert.deepEqual(drawn, [], "the guest entrance flashed for a signed-in person");
  assert.equal(seen.sessions, 1, "a signed-in start asked for the session more than once before leaving the page");
  await entrance.close();
}

async function keepsWhatTheVisitorTyped(site) {
  const entrance = await open(site, INVITE, { app: "waits" });
  const { page } = entrance;
  await page.locator(`${FRAME} ${FIELD}`).click();
  await page.keyboard.type("Ada Lovelace");
  await page.keyboard.press("ArrowLeft");
  entrance.release();
  await page.locator(FRAME).waitFor({ state: "detached" });
  await page.keyboard.type("!");
  assert.equal(await page.locator(FIELD).inputValue(), "Ada Lovelac!e", "the name, the focus or the cursor was lost when the app took over");
  await page.getByRole("button", { name: "Join call", exact: true, disabled: false }).waitFor();
  assert.equal(await page.getByRole("dialog").count(), 0, "the permission sheet covered the form while the visitor was typing");
  await entrance.close();
}

async function clearsTheFrameForAnAddressWithNoCall(site) {
  const { page, close } = await open(site, NOT_A_CALL);
  await page.getByText("Not Found").waitFor();
  assert.equal(await page.locator(FRAME).count(), 0, "the entrance stayed on a page that is no call");
  await close();
}

async function saysWhenTheAppCannotLoad(site) {
  const { page, close } = await open(site, INVITE, { app: "fails" });
  await page.waitForURL(/__reload=/); // One reload on its own, then it says so.
  await page.getByText("This page didn’t finish loading.").waitFor();
  await close();
}
