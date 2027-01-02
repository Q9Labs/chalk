import { readRememberedDevices } from "@q9labsai/chalk-react";
import { reloadRejoinStorageKey } from "@q9labsai/chalk-client";
import { automaticEntryDecision } from "../components/space/browser-autoplay";
import { savedDisplayName } from "../components/space/saved-name";
import { isAfterCallReload, reloadLatest, shouldReloadOnce } from "../lib/page-reload";
import { hasSignedInHint } from "../lib/signed-in-hint";
import { isEntrancePath, isStartPath } from "../lib/theme";
import { ENTRANCE_FRAME_ID, ENTRANCE_STACKED_QUERY, ENTRANCE_TEMPLATE_IDS, ENTRANCE_TOUCHED, nameFieldIn, removeEntranceFrame } from "./entrance-frame";

// Inlined at the top of the body, right after the templates.
const script = document.currentScript;
const name = savedDisplayName();
if (script && opensOnTheNameStep()) drawFrame(script);
for (const id of Object.values(ENTRANCE_TEMPLATE_IDS)) document.getElementById(id)?.remove();
script?.remove();

/** Whether the app's first screen here is the name step. Every other opening keeps the joining card the page's own CSS draws. */
function opensOnTheNameStep(): boolean {
  const path = window.location.pathname;
  if (!isEntrancePath(path)) return false;
  // On the start page a signed-in person goes on to a call from their own account and must not see the guest entrance first.
  if (isStartPath(path) ? hasSignedInHint() : isResumingCall()) return false;
  return !automaticEntryDecision(false, name, Boolean(readRememberedDevices()), isAfterCallReload()).arrive;
}

function isResumingCall(): boolean {
  try {
    return window.sessionStorage.getItem(reloadRejoinStorageKey) !== null;
  } catch {
    return false;
  }
}

function drawFrame(before: Element): void {
  const template = document.getElementById(window.matchMedia(ENTRANCE_STACKED_QUERY).matches ? ENTRANCE_TEMPLATE_IDS.stacked : ENTRANCE_TEMPLATE_IDS.wide);
  if (!(template instanceof HTMLTemplateElement)) return;
  const frame = document.createElement("div");
  frame.id = ENTRANCE_FRAME_ID;
  frame.appendChild(template.content.cloneNode(true));
  const theme = document.documentElement.getAttribute("data-chalk-theme") ?? "dark";
  for (const themed of frame.querySelectorAll("[data-chalk-theme]")) themed.setAttribute("data-chalk-theme", theme);
  if (!("setSinkId" in HTMLMediaElement.prototype)) frame.querySelector('[aria-label^="Speaker:"]')?.parentElement?.remove();
  before.parentNode?.insertBefore(frame, before);
  const field = nameFieldIn(frame);
  if (field) fillName(frame, field);
  // The hint can be missing for a person who is signed in. The app sends them on; take the guest entrance away already.
  window.chalkEarlySession?.then(
    (session) => session.ok && removeEntranceFrame(),
    () => undefined,
  );
  window.addEventListener("error", (event) => event.target instanceof HTMLScriptElement && event.target.type === "module" && appFailedToLoad(frame), true);
}

function fillName(frame: Element, field: HTMLInputElement): void {
  const touched = () => frame.setAttribute(ENTRANCE_TOUCHED, "");
  field.addEventListener("input", touched);
  field.addEventListener("pointerdown", touched);
  if (!name) return field.focus({ preventScroll: true });
  field.value = name;
  // The face is drawn from the name by code that only the app carries, so the tile waits for it with the name alone.
  const face = frame.querySelector('[role="img"]');
  if (face?.nextElementSibling) face.nextElementSibling.textContent = name;
  face?.remove();
}

/** The network dropped or a deploy replaced the files: nothing on the frame would ever work, so load the page again. */
function appFailedToLoad(frame: Element): void {
  const status = frame.querySelector('form [role="status"]');
  const offline = navigator.onLine === false;
  if (offline) window.addEventListener("online", () => reloadLatest(), { once: true });
  else if (shouldReloadOnce()) return reloadLatest();
  if (status) status.textContent = offline ? "You’re offline. This page finishes loading once you’re back." : "This page didn’t finish loading. Check your connection and reload it.";
}
