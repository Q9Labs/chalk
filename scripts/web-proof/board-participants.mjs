// The participants of a board proof: what their pages did, why the proof failed, and leaving the call.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const directory = "artifacts/board-failure";
const logs = new WeakMap();

// Runs in the page.
const boardState = () => {
  const attributes = (element) => Object.fromEntries([...element.attributes].filter(({ name }) => name.startsWith("data-")).map(({ name, value }) => [name, value]));
  const board = document.querySelector(".chalk-board");
  return {
    tiles: [...document.querySelectorAll("[data-stage-item]")].map(attributes),
    board: board && { ...attributes(board), status: [...board.querySelectorAll('[role="status"], [role="alert"]')].map((element) => element.textContent) },
  };
};

const REPEATING = new Set(["ping", "pong", "cursor", "view", "view_ack"]);

/** One board frame without its drawing or token: only what decides whether the board is open. Null for the frames that repeat all call long. */
export function boardFrameLine(payload) {
  const { type, presenting, revision, reason, code } = JSON.parse(payload);
  if (REPEATING.has(type)) return null;
  return JSON.stringify({ type, presenting, revision, reason, code });
}

/** Keeps the page's errors, failed requests and board frames, so a failure can say what led to it. */
export function watchBoardPage(page) {
  const lines = [];
  logs.set(page, lines);
  // The nightly run prints this in a public log, so no address is kept: it could be an invite.
  const add = (line) => lines.push(`${new Date().toISOString()} ${line.replace(/\w+:\/\/\S+/g, "<url>")}`.slice(0, 300));
  page.on("console", (message) => message.type() === "error" && add(`console: ${message.text()}`));
  page.on("pageerror", (error) => add(`page error: ${error.message}`));
  page.on("requestfailed", (request) => add(`request failed: ${request.resourceType()} ${request.failure()?.errorText}`));
  page.on("websocket", (socket) => {
    if (!new URL(socket.url()).pathname.endsWith("/whiteboard")) return;
    add("board socket opened");
    const note =
      (direction) =>
      ({ payload }) => {
        const line = boardFrameLine(payload);
        if (line) add(`board ${direction} ${line}`);
      };
    socket.on("framesent", note("sent"));
    socket.on("framereceived", note("received"));
    socket.on("close", () => add("board socket closed"));
  });
}

/** Prints each page's state, so the job log holds it, and saves a screenshot next to it. */
export async function saveBoardFailure(browser, name) {
  await mkdir(directory, { recursive: true });
  const pages = browser.contexts().flatMap((context) => context.pages());
  for (const [index, page] of pages.entries()) {
    const file = join(directory, `${name}-${index + 1}`);
    const state = await page.evaluate(boardState).catch((error) => ({ unreadable: error.message }));
    const report = JSON.stringify({ page: file, ...state, log: (logs.get(page) ?? []).slice(-60) }, null, 1);
    console.log(report);
    await writeFile(`${file}.json`, report);
    await page.screenshot({ path: `${file}.png`, timeout: 5000 }).catch((error) => console.log(`${file}: no screenshot: ${error.message}`));
  }
}

export async function closeBoardParticipants(browser) {
  for (const context of browser.contexts()) {
    for (const page of context.pages()) {
      await page
        .getByRole("button", { name: "Leave call", exact: true })
        .click({ timeout: 2000 })
        .catch(() => {});
    }
    await context.close();
  }
}
