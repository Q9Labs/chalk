#!/usr/bin/env node
// Drives the last minutes of a call: Ada starts a call from the dashboard and a guest joins by its link. Five minutes from the
// limit both see a bar under the header (only the host's adds time) and the host's tab names the time left. The host closes the
// bar and adds 30 minutes from the chip it leaves by the timer; in the last minute the bar comes back red, and the call ends.
//
//   node .agents/skills/verify-chalk/scripts/call-time-limit.mjs <run-id> [--web <origin>]
//
// Deadlines are moved with the API's set-deadline operation so the journey does not wait an hour; the bar, chip, extension
// and end are the product's own.
import { randomUUID } from "node:crypto";
import { runJourney } from "./journey.mjs";

const minute = 60_000;
const wait = 60_000;
const endWait = 120_000;

await runJourney("call-time-limit", async ({ step, person, enterLink, shot, system, seed, web }) => {
  const ada = await person("Ada Fixture", 1);
  const guest = await person("Guest Ravi", 2);
  let tenantId;
  let spaceId;

  const bar = (who) => who.page.locator('[data-part="time-limit-bar"]');
  const chip = (who) => who.page.locator('[data-part="time-limit-chip"]');
  const episode = async () => {
    const { episodes } = await system("GET", `/v1/tenants/${tenantId}/spaces/${spaceId}/episodes`);
    if (!episodes.at(0)) throw new Error(`Space ${spaceId} has no Episode`);
    return episodes[0];
  };
  const setDeadline = async (at) => {
    const { id } = await episode();
    const response = await fetch(new URL(`/v1/tenants/${tenantId}/spaces/${spaceId}/episodes/${id}/deadline`, web), {
      method: "POST",
      headers: { Authorization: `Bearer ${seed.systemToken}`, "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ deadline_at: new Date(at).toISOString() }),
    });
    if (!response.ok) throw new Error(`set deadline answered HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
  };
  const untilEpisode = async (ok, what) => {
    const until = Date.now() + wait;
    for (;;) {
      const current = await episode();
      if (ok(current)) return current;
      if (Date.now() > until) throw new Error(`${what}: Episode is ${JSON.stringify({ status: current.status, deadline_at: current.deadline_at, end_reason: current.end_reason })}`);
      await ada.page.waitForTimeout(500);
    }
  };
  const title = () => ada.page.evaluate(() => document.title);

  await step("Ada signs in and starts a call from the dashboard", async () => {
    await ada.page.goto(new URL("/dashboard", web).href);
    await ada.page.getByRole("button", { name: "Continue with Google" }).click();
    await ada.page.getByRole("link", { name: "Ada", exact: true }).click();
    await ada.page.getByRole("heading", { name: "Recent calls" }).waitFor({ timeout: wait });
    const { tenants } = await system("GET", "/v1/tenants?page_size=100");
    tenantId = tenants.find((tenant) => tenant.external_id === "google:local:fixture_ada")?.id;
    if (!tenantId) throw new Error("Ada's workspace is not in the tenant list");
    await ada.page.getByRole("button", { name: "Start a call", exact: true }).first().click();
    await ada.page.getByRole("dialog").getByRole("button", { name: "Join call", exact: true }).click();
    await ada.page.waitForURL(/\/dashboard\/call\/[0-9a-f-]{36}\/join$/, { timeout: wait });
    await ada.page.getByRole("region", { name: "Space stage", exact: true }).waitFor({ timeout: wait });
    spaceId = new URL(ada.page.url()).pathname.split("/")[3];
  });

  await step("a guest joins by the call's link", async () => {
    // The web app has no in-call admission switch, so the API lets the guest straight in.
    await system("PATCH", `/v1/tenants/${tenantId}/spaces/${spaceId}`, { admission_policy: { mode: "open" } });
    const invite = await system("PATCH", `/v1/tenants/${tenantId}/spaces/${spaceId}/public-invite`, { enabled: true });
    const canonical = new URL(invite.canonical_url);
    await enterLink(guest, new URL(`${canonical.pathname}${canonical.search}`, web).href);
    await guest.page.getByRole("button", { name: `Video tile for ${guest.name}`, exact: true }).waitFor({ timeout: wait });
    await ada.page.getByRole("button", { name: `Video tile for ${guest.name}`, exact: true }).waitFor({ timeout: wait });
  });

  await step("five minutes out, both see the bar under the header and only the host's adds time", async () => {
    await setDeadline(Date.now() + 4.5 * minute);
    await bar(ada).waitFor({ timeout: wait });
    await bar(guest).waitFor({ timeout: wait });
    await bar(ada).getByRole("button", { name: "Add 30 min", exact: true }).waitFor({ timeout: wait });
    if ((await bar(guest).getByRole("button", { name: "Add 30 min", exact: true }).count()) > 0) throw new Error("the guest's bar offers to add time");
    const guestText = await bar(guest).textContent();
    if (!guestText?.includes("The host can extend this call.")) throw new Error(`the guest's bar says ${guestText}`);
    // The host's tab names the time left too, for a host working in another tab.
    const named = await title();
    if (!/^\d:\d\d left · /.test(named)) throw new Error(`the host's tab title is "${named}"`);
    await shot(ada, "five-minute-bar");
    await shot(guest, "five-minute-bar");
    return { title: named, guest: guestText };
  });

  await step("closing the bar leaves the host a chip by the timer that adds 30 minutes", async () => {
    await bar(ada).getByRole("button", { name: "Dismiss", exact: true }).click();
    await bar(ada).waitFor({ state: "hidden", timeout: wait });
    await chip(ada).waitFor({ timeout: wait });
    await shot(ada, "closed-to-chip");
    await chip(ada).hover();
    await ada.page.waitForFunction(() => document.querySelector('[data-part="time-limit-chip"]')?.hasAttribute("data-open"), null, { timeout: wait });
    await ada.page.waitForTimeout(400);
    await shot(ada, "chip-hover");
    const before = Date.parse((await episode()).deadline_at);
    await chip(ada).click();
    const moved = await untilEpisode((current) => Date.parse(current.deadline_at) >= before + 29 * minute, "the deadline did not move");
    await chip(ada).waitFor({ state: "hidden", timeout: wait });
    await bar(guest).waitFor({ state: "hidden", timeout: wait });
    await ada.page.waitForFunction(() => !/ left · /.test(document.title), null, { timeout: wait });
    await shot(ada, "after-adding-time");
    return { before: new Date(before).toISOString(), after: moved.deadline_at, title: await title() };
  });

  await step("in the last minute the bar comes back red for both, and the call ends at its limit", async () => {
    // A deadline may not fall within a minute of the call's start, so a fast run sets it just past that.
    await setDeadline(Math.max(Date.now() + 50_000, Date.parse((await episode()).created_at) + 62_000));
    for (const who of [ada, guest]) await who.page.locator('[data-part="time-limit-bar"][data-urgent="true"]').waitFor({ timeout: wait });
    await shot(ada, "last-minute");
    await shot(guest, "last-minute");
    for (const who of [ada, guest]) await who.page.getByRole("heading", { name: "The call reached its time limit", exact: true }).waitFor({ timeout: endWait });
    const ended = await untilEpisode((current) => current.status === "ended", "the call did not end");
    if (ended.end_reason !== "maximum_duration") throw new Error(`end_reason was ${ended.end_reason}`);
    await shot(ada, "ended");
  });
});
