import { afterEach, describe, expect, it, vi } from "vitest";
import { ManualClock } from "../../tests/helpers/manual-clock";
import { recordingClient, settle, syncClient } from "../../tests/helpers/sync-v1";
import { syncDialHost } from "../sync/connect-diagnostics";
import { createDirectFirstWebSocketFactory } from "../sync/direct-first";
import type { SyncSocket } from "../sync/types";
import type { TransportDiagnostic } from "../transport-diagnostics";
import { diagnosticEvent, transportEvent } from "./events";

afterEach(() => {
  vi.unstubAllGlobals();
});

/** A Sync dial that closes with 1006 before it opens, as the 8 Dec guest's did: what the transport and the join report. */
async function failedDial(attempts: number) {
  const diagnostics: TransportDiagnostic[] = [];
  const { client, clock, sockets } = recordingClient({ url: "wss://Sync.Chalk.Example/v1/sync?token=never-sent", reconnectDelayMs: 1, onDiagnostic: (event) => diagnostics.push(event) });
  const started = client.start().catch(() => undefined);
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    await settle();
    sockets.at(-1)!.close(1006);
    await settle();
    clock.advance(0);
    await settle();
    clock.advance(1_000);
  }
  await settle();
  const failure = client.getSnapshot().connection.connectFailure;
  client.stop();
  await started;
  return { diagnostics, failure };
}

describe("a failed Sync dial", () => {
  it("names the host it dialled, the attempt, and that Firefox exposes no connection type", async () => {
    vi.stubGlobal("navigator", { onLine: true, userAgent: "Mozilla/5.0 (X11; Linux x86_64; rv:159.0) Gecko/20100101 Firefox/159.0" });
    const { diagnostics, failure } = await failedDial(2);
    expect(failure).toMatchObject({ stage: "upgrade", closeCode: 1006, attempt: 2, host: "sync.chalk.example" });
    const closes = diagnostics.filter((event) => event.event === "sync_socket_close" && event.close_code === 1006).map(transportEvent);
    expect(closes).toEqual([expect.objectContaining({ type: "sync_socket_close", close_code: 1006, attempt: 1, sync_host: "sync.chalk.example", online: true, network_type: "absent", effective_type: "absent" }), expect.objectContaining({ attempt: 2 })]);
    const joined = diagnosticEvent({ event: "sync_connect_failed", state: "joining", epoch: 1, timestamp: 0, code: "sync_start_failed", sync: failure! });
    expect(joined).toMatchObject({ type: "sync_connect_failed", close_code: 1006, attempt: 2, sync_host: "sync.chalk.example", online: true, network_type: "absent", effective_type: "absent" });
    expect(JSON.stringify(joined)).not.toContain("never-sent");
  });

  it("carries Chrome's effective type and an offline browser", async () => {
    vi.stubGlobal("navigator", { onLine: false, connection: { effectiveType: "3g" } });
    const event = diagnosticEvent({ event: "connection_failed", state: "joining", epoch: 1, timestamp: 0, code: "sync_start_failed" });
    expect(event).toMatchObject({ online: false, network_type: "absent", effective_type: "3g" });
  });

  it("leaves other events as they were", () => {
    vi.stubGlobal("navigator", { onLine: true, connection: { type: "wifi", effectiveType: "4g" } });
    expect(diagnosticEvent({ event: "state_changed", state: "live", epoch: 1, timestamp: 0 })).not.toHaveProperty("online");
    expect(transportEvent({ event: "media_state", phase: "connected" })).not.toHaveProperty("effective_type");
  });

  it("names the attempt a late close belongs to, not the one dialling now", async () => {
    const diagnostics: TransportDiagnostic[] = [];
    const sockets: HeldSocket[] = [];
    const clock = new ManualClock();
    const client = syncClient({ clock, reconnectDelayMs: 1, onDiagnostic: (event) => diagnostics.push(event), webSocket: held(sockets) });
    const started = client.start().catch(() => undefined);
    await settle();
    // The dial deadline is ten seconds; the client gives up on the first socket without waiting for its close.
    clock.advance(10_000);
    await tick(clock);
    expect(sockets).toHaveLength(2);
    sockets[0]!.onclose?.({ code: 1006 });
    const late = diagnostics.find((event) => event.event === "sync_socket_close" && event.close_code === 1006);
    expect(late).toMatchObject({ attempt: 1 });
    client.stop();
    await started;
  });

  it("names the host the direct-first socket is on", async () => {
    const diagnostics: TransportDiagnostic[] = [];
    const sockets: HeldSocket[] = [];
    const clock = new ManualClock();
    const webSocket = createDirectFirstWebSocketFactory({ directUrl: "wss://direct.chalk.example", inner: held(sockets), clock, memory: new Map() });
    const client = syncClient({ clock, url: "wss://tunnel.chalk.example/v1/sync", reconnectDelayMs: 1, onDiagnostic: (event) => diagnostics.push(event), webSocket });
    const started = client.start().catch(() => undefined);
    await settle();
    sockets[0]!.onopen?.();
    sockets[0]!.onclose?.({ code: 1006 });
    await tick(clock);
    expect(sockets).toHaveLength(2);
    // The direct path failed before a frame, so the next dial goes through the Tunnel.
    sockets.at(-1)!.onclose?.({ code: 1006 });
    const hosts = diagnostics.filter((event) => event.event === "sync_socket_close" && event.close_code === 1006).map((event) => event.sync_host);
    expect(hosts).toEqual(["direct.chalk.example", "tunnel.chalk.example"]);
    client.stop();
    await started;
  });

  it("drops the trailing dot of a fully qualified host", () => {
    expect(syncDialHost("wss://sync.chalk.example./v1/sync")).toBe("sync.chalk.example");
    expect(syncDialHost("wss://sync.chalk.example.:9443/v1/sync")).toBe("sync.chalk.example:9443");
    expect(syncDialHost("wss://[::1]:443/v1/sync")).toBe("[::1]");
  });
});

async function tick(clock: ManualClock) {
  await settle();
  clock.advance(0);
  await settle();
  clock.advance(1_000);
  await settle();
}

/** A socket whose close event comes only when the test sends it, as a browser's can arrive after the client has moved on. */
type HeldSocket = SyncSocket & { readonly url: string };
function held(sockets: HeldSocket[]) {
  return {
    connect(url: string): HeldSocket {
      const socket: HeldSocket = { url, onopen: null, onmessage: null, onclose: null, onerror: null, send: () => undefined, close: () => undefined };
      sockets.push(socket);
      return socket;
    },
  };
}
