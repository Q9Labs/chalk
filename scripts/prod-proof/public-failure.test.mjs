import assert from "node:assert/strict";
import { createServer } from "node:net";
import test from "node:test";
import { command, publicFailure, request } from "./runtime.mjs";

function line(error) {
  const lines = [];
  publicFailure("setup-or-capture", error, (text) => lines.push(text));
  return lines[0];
}
const thrownBy = (run) => run().then(assert.fail, (error) => error);

test("an error with no public reason names its class, system code, message shape and proof line", async () => {
  // A port just closed refuses, so fetch fails the way it does against a dead server.
  const server = createServer().listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  await new Promise((resolve) => server.close(resolve));
  const refused = await thrownBy(() => request({ api_url: url, web_url: url }, "GET", "/v1/ping?sig=secret"));
  assert.match(line(refused), /^PROOF setup-or-capture: failed \(TypeError ECONNREFUSED: fetch failed at runtime\.mjs:\d+( < public-failure\.test\.mjs:\d+)*\)$/);
  const exited = await thrownBy(() => command("node", ["-e", "process.exit(3)", "secret-argument"]));
  assert.match(line(exited), /^PROOF setup-or-capture: failed \(Error: node failed \(exit 3\) at runtime\.mjs:\d+/);
  assert.match(line(new AggregateError([exited])), /failed \(Error: node failed \(exit 3\) at /);
});

test("a browser error names the call, the page's error class and the network code", () => {
  const stack = (message) => Object.assign(new Error(message), { stack: `Error: ${message}\n    at playCall (file:///home/runner/work/chalk/chalk/scripts/prod-proof/call-play.mjs:78:18)\n    at async captureCall (file:///home/runner/work/chalk/chalk/scripts/prod-proof/call-artifacts.mjs:90:5)` });
  const where = "at call-play.mjs:78 < call-artifacts.mjs:90";
  assert.equal(line(stack("page.evaluate: ChalkError: Recording 0198 of guest@example.com is not active")), `PROOF setup-or-capture: failed (Error: page.evaluate ChalkError ${where})`);
  assert.equal(line(stack("page.goto: net::ERR_CONNECTION_RESET at https://chalkmeet.com/join?token=secret")), `PROOF setup-or-capture: failed (Error: page.goto net::ERR_CONNECTION_RESET ${where})`);
  assert.equal(line(stack("page.evaluate: Target page, context or browser has been closed")), `PROOF setup-or-capture: failed (Error: page.evaluate Target page, context or browser has been closed ${where})`);
});

test("free text, odd codes and odd class names stay private", () => {
  const error = Object.assign(new Error("token eyJhbGciOi.secret for guest@example.com\n    at https://signed.example/?sig=secret"), { code: "sk_live_secret" });
  error.name = "guest@example.com";
  error.stack = `${error.name}: ${error.message}`;
  assert.equal(line(error), "PROOF setup-or-capture: failed (unknown)");
  assert.equal(line("secret"), "PROOF setup-or-capture: failed (unknown)");
});

test("an API failure keeps any status and fixed error code", () => {
  const failure = (status, apiCode) => Object.assign(new Error("private"), { reason: "api", status, apiCode });
  assert.equal(line(failure(409, "episode.capacity_exceeded")), "PROOF setup-or-capture: failed (api:409:episode.capacity_exceeded)");
  assert.equal(line(failure(415, "recording.not_active")), "PROOF setup-or-capture: failed (api:415:recording.not_active)");
  assert.equal(line(failure("secret", "https://signed.example/?sig=secret")), "PROOF setup-or-capture: failed (api:unknown:unknown)");
});
