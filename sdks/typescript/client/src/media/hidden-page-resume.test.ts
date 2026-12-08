import { expect, test } from "vitest";
import { HiddenPageResume } from "./hidden-page-resume";
import { HIDDEN_PAGE_RESUME_WINDOW_MS, HIDDEN_PAGE_SESSION_EXPIRY_MS } from "./sfu-limits";

function resume(live: { value: boolean }) {
  const replaced: number[] = [];
  const page = new HiddenPageResume(
    () => !live.value,
    () => replaced.push(1),
  );
  return { page, replaced };
}

test("a page back from a long hide with a dropped path opens a fresh session instead of restarting ICE", () => {
  const live = { value: false };
  const { page, replaced } = resume(live);
  page.page(true, 0);
  page.page(false, HIDDEN_PAGE_SESSION_EXPIRY_MS);
  expect(replaced).toHaveLength(1);
  expect(page.presumedExpired(HIDDEN_PAGE_SESSION_EXPIRY_MS)).toBe(false);
});

test("a path that drops just after the page returns is the expired session", () => {
  const live = { value: true };
  const { page, replaced } = resume(live);
  page.page(true, 0);
  page.page(false, 30_000);
  expect(replaced).toHaveLength(0);
  // An ICE restart in the window would target the closed session.
  expect(page.presumedExpired(31_000)).toBe(true);
  live.value = false;
  page.check(32_000);
  expect(replaced).toHaveLength(1);
});

test("a drop after the window is an ordinary fault for ICE to handle", () => {
  const live = { value: true };
  const { page, replaced } = resume(live);
  page.page(true, 0);
  page.page(false, 30_000);
  live.value = false;
  page.check(30_000 + HIDDEN_PAGE_RESUME_WINDOW_MS);
  expect(replaced).toHaveLength(0);
  expect(page.presumedExpired(30_000 + HIDDEN_PAGE_RESUME_WINDOW_MS)).toBe(false);
});

test("a short hide keeps the session and its ICE restart", () => {
  const live = { value: false };
  const { page, replaced } = resume(live);
  page.page(true, 0);
  page.page(true, 4000);
  page.page(false, HIDDEN_PAGE_SESSION_EXPIRY_MS - 1);
  expect(replaced).toHaveLength(0);
  expect(page.presumedExpired(HIDDEN_PAGE_SESSION_EXPIRY_MS)).toBe(false);
});
