import { createRequire } from "node:module";
import { maskCredentials, save } from "./runtime.mjs";

const requireSDK = createRequire(new URL("../../sdks/typescript/client/package.json", import.meta.url));
const { chromium } = requireSDK("playwright");

const joinTimeoutMs = 60_000;

/**
 * Joins the deployed web app to a held call through the Space's public invite, the way a student enters, and watches the tab for a
 * reload. A deploy must never reload a tab that is in a call: the reload tears down its media. The tab counts every main-frame
 * document load after it reached the stage, and reports whether the stage is still showing.
 */
export async function joinWebTab(run, space) {
  const invite = await run.ownerRequest("PATCH", `${run.tenantPath}/spaces/${space.id}/public-invite`, { enabled: true });
  const canonical = new URL(invite.canonical_url);
  // Rebase the environment's invite onto the selected web build, never its API.
  const entry = new URL(`${canonical.pathname}${canonical.search}${canonical.hash}`, run.config.web_url);
  maskCredentials({ inviteToken: canonical.hash.slice(1), inviteCredential: entry.href, canonicalCredential: invite.canonical_url });
  const browser = await chromium.launch({ headless: true, args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--autoplay-policy=no-user-gesture-required"] });
  const close = () => browser.close();
  run.resources.push({ kind: "web-tab-browser", dispose: close });
  const context = await browser.newContext({ permissions: ["camera", "microphone"] });
  const page = await context.newPage();
  await page.goto(entry.href, { waitUntil: "domcontentloaded", timeout: joinTimeoutMs });
  await page.getByLabel("Your name").fill("Deploy hold web tab", { timeout: joinTimeoutMs });
  await page.getByRole("button", { name: "Join call", exact: true }).click({ timeout: joinTimeoutMs });
  const stage = page.getByRole("region", { name: "Space stage", exact: true });
  await stage.waitFor({ state: "visible", timeout: joinTimeoutMs });
  // A load event means a new document: a reload or a full navigation. Same-document route changes do not fire it.
  const reloads = [];
  page.on("load", () => reloads.push(Date.now()));
  // What the person in the tab is told about the connection, each text once, with when it first showed.
  const notices = new Map();
  const notice = page.locator('[data-part="connection-status"]').or(page.getByText(/^Back in the call/));
  const watch = setInterval(async () => {
    for (const text of await notice.allInnerTexts().catch(() => [])) if (!notices.has(text)) notices.set(text, Date.now());
  }, 200);
  run.resources.push({ kind: "web-tab-watch", dispose: async () => clearInterval(watch) });
  return {
    async judge() {
      clearInterval(watch);
      const onStage = await stage.isVisible().catch(() => false);
      const evidence = { reloads: reloads.length, reloadedAtMs: reloads, onStageAtEnd: onStage, notices: Object.fromEntries(notices) };
      await save(`${run.directory}/deploy-hold-web.json`, evidence);
      const failures = [];
      if (reloads.length > 0) failures.push(`the web tab reloaded ${reloads.length} time(s) during the call`);
      if (notices.size > 0) failures.push(`the web tab told its person: ${[...notices.keys()].join(", ")}`);
      if (!onStage) failures.push("the web tab was no longer on the call stage at the end");
      return { evidence, failures };
    },
    async leave() {
      const leave = page.getByRole("button", { name: "Leave call", exact: true });
      if (await leave.count()) {
        await stage.hover().catch(() => {});
        await leave.click().catch(() => {});
      }
      await close();
      await run.ownerRequest("PATCH", `${run.tenantPath}/spaces/${space.id}/public-invite`, { enabled: false });
    },
  };
}
