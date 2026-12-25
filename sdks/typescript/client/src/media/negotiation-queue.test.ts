import { expect, it } from "vitest";
import { ConnectionClosedError, NegotiationQueue, type NegotiationOptions, type NegotiationStep } from "./negotiation-queue";
import { SFUError } from "./types";

const never = () => new Promise<never>(() => {});
const settled = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function queue() {
  const sdp = new NegotiationQueue();
  const failures: unknown[] = [];
  const timeout = new SFUError("too long", "negotiation_timeout");
  const run = <T>(operation: (step: NegotiationStep) => Promise<T>, options: Partial<NegotiationOptions> = {}) => sdp.run(operation, { requireCurrent: () => {}, timeoutMs: 1000, timeout, failed: (error) => failures.push(error), ...options });
  return { sdp, failures, timeout, run };
}

it("runs one step at a time, in order", async () => {
  const { sdp, run } = queue();
  const log: string[] = [];
  const step = (name: string) =>
    run(async () => {
      log.push(`${name} starts`);
      await settled();
      log.push(`${name} ends`);
    });
  await Promise.all([step("first"), step("second")]);
  expect(log).toEqual(["first starts", "first ends", "second starts", "second ends"]);
  expect(sdp.pending).toBe(0);
});

it("ends a hanging step with its connection and runs the next one", async () => {
  const { sdp, failures, run } = queue();
  const hanging = expect(run(never)).rejects.toBeInstanceOf(ConnectionClosedError);
  const next = run(async () => "on the new connection");
  await settled();
  sdp.connectionClosed(true);
  await hanging;
  expect(await next).toBe("on the new connection");
  expect(failures).toEqual([]);
});

it("keeps the turn of the step that replaces its own connection", async () => {
  const { sdp, run } = queue();
  const publish = run(async (step) => {
    await step.replacesConnection(async () => {
      await settled();
      sdp.connectionClosed(true);
    });
    return "published on the new connection";
  });
  expect(await publish).toBe("published on the new connection");
});

it("ends the step that waits for a replacement when the call starts over meanwhile", async () => {
  const { sdp, run } = queue();
  const waiting = expect(run((step) => step.replacesConnection(never))).rejects.toBeInstanceOf(ConnectionClosedError);
  await settled();
  sdp.connectionClosed(false);
  await waiting;
});

it("never lets a step of a closed connection replace the next one", async () => {
  const { sdp, run } = queue();
  let connection = "new";
  let late: Promise<unknown> = Promise.resolve();
  let answer = () => {};
  const old = run(async (step) => {
    await new Promise<void>((resolve) => (answer = resolve));
    late = step.replacesConnection(async () => void (connection = "replaced again")).catch((error: unknown) => error);
  }).catch(() => {});
  await settled();
  sdp.connectionClosed(true);
  await old;
  answer();
  await settled();
  expect(await late).toBeInstanceOf(ConnectionClosedError);
  expect(connection).toBe("new");
});

it("lets a close request finish without holding up the next connection", async () => {
  const { sdp, run } = queue();
  let answer = (_value: string) => {};
  const close = run(() => new Promise<string>((resolve) => (answer = resolve)), { finishesAlone: true });
  const next = run(async () => "next");
  await settled();
  sdp.connectionClosed(true);
  expect(await next).toBe("next");
  answer("closed on the server");
  expect(await close).toBe("closed on the server");
});

it("reports a step that runs out of time on an open connection, once", async () => {
  const { failures, timeout, run } = queue();
  await expect(run(never, { timeoutMs: 5 })).rejects.toBe(timeout);
  expect(failures).toEqual([timeout]);
});

it("stops waiting for the browser when the connection closes", async () => {
  const { sdp } = queue();
  const offer = expect(sdp.whileOpen(never())).rejects.toBeInstanceOf(ConnectionClosedError);
  sdp.connectionClosed(false);
  await offer;
  expect(await sdp.whileOpen(Promise.resolve("next offer"))).toBe("next offer");
});
