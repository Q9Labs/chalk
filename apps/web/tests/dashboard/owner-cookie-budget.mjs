import { strict as assert } from "node:assert";

function seats(cookies) {
  return cookies.filter((cookie) => /^local_chalk_seats?$|^local_chalk_seat_/.test(cookie.name));
}
export async function proveCookieBudget(context, origin, endFixtureEpisode) {
  const page = await context.newPage();
  try {
    await page.goto(`${origin}/dashboard`);
    for (let space = 1; space <= 12; space++) {
      let spaceId;
      for (let batch = 0; batch < 5; batch++) {
        const subject = await page.evaluate(
          async ({ space, spaceId, batch }) => {
            const session = await (await fetch("/auth/session")).json();
            const post = async (path, body) => {
              const response = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json", "X-CSRF-Token": session.csrfToken }, body: JSON.stringify(body) });
              const dto = await response.json();
              if (!response.ok) throw new Error(`Cookie-budget Space ${space}, batch ${batch + 1}, ${body.action}: HTTP ${response.status} (${dto.error?.code})`);
              return dto;
            };
            if (!spaceId) {
              const { call } = await post("/dashboard-api/home", { action: "create-call", name: "Cookie budget fixture", admission: "anyone", idempotencyKey: crypto.randomUUID() });
              spaceId = call.id;
            }
            let subject;
            for (let join = 0; join < 5; join++) {
              const { access } = await post("/dashboard-api/call", { action: "join", spaceId, idempotencyKey: crypto.randomUUID() });
              subject = access.subject;
            }
            return subject;
          },
          { space, spaceId, batch },
        );
        spaceId = subject.space_id;
        // End outside the browser: release the five real SFU reservations without clearing cookies.
        await endFixtureEpisode(subject);
      }
    }
    const cookies = await context.cookies();
    assert(
      cookies.some((cookie) => cookie.name === "local_chalk_session"),
      "300 joins must not evict the session cookie",
    );
    assert(
      cookies.some((cookie) => cookie.name === "local_chalk_binding"),
      "300 joins must not evict the binding cookie",
    );
    assert.equal(seats(cookies).length, 1, "Seat-cookie count must be independent of joins and Spaces");
    // Every session read writes the readable signed-in hint beside these, so a real browser holds five.
    const named = ["local_chalk_session", "local_chalk_binding", "local_chalk_tenant", "local_chalk_seats", "chalk_signed_in"];
    assert(cookies.length <= 5 && cookies.every((cookie) => named.includes(cookie.name)), `Expected only session, binding, Tenant, seat cache and signed-in hint, got ${cookies.map((cookie) => cookie.name).join(", ")}`);
    for (const cookie of seats(cookies)) {
      assert(cookie.value.length < 4096, "The bounded seat cache must fit in one cookie");
      assert(cookie.expires <= Date.now() / 1000 + 301, "Seats must expire with real credentials, not after 24 hours");
    }
    assert.equal((await context.request.get(`${origin}/auth/session`)).status(), 200);
    console.log(`PASS: 300 real dashboard joins across 12 Spaces leave ${cookies.length} Chromium cookies; session and binding survive`);
  } finally {
    await page.close();
  }
}
export async function assertNoSeatCookies(context) {
  assert.deepEqual(seats(await context.cookies()), [], "Leaving/ending/signing out must clear all seat cookies");
}
export async function proveSignOutCleanup(context, origin) {
  // Exercise migration cleanup for both earlier deployed and reviewed cookie names.
  await context.addCookies(["seats", `seat_${crypto.randomUUID()}`, `seat_${crypto.randomUUID()}_${crypto.randomUUID()}`].map((purpose) => ({ name: `local_chalk_${purpose}`, value: "stale-seat-fixture", url: origin, httpOnly: true, sameSite: "Lax" })));
  const session = await (await context.request.get(`${origin}/auth/session`)).json();
  const response = await context.request.post(`${origin}/auth/sign-out`, { headers: { Origin: origin, "X-CSRF-Token": session.csrfToken }, data: {} });
  assert.equal(response.status(), 200);
  await assertNoSeatCookies(context);
  assert(!(await context.cookies()).some((cookie) => ["local_chalk_session", "local_chalk_binding"].includes(cookie.name)));
  console.log("PASS: sign-out clears current and legacy seat cookies as well as session and binding");
}
