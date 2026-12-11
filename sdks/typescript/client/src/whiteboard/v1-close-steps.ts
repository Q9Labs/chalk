export type ClientPhase = "idle" | "connecting" | "authenticating" | "live" | "stopped";
export type CloseStep = "step-down" | "retry-hello" | "reconnect" | "fail";
/**
 * What a close before welcome means. Sync closes a hello it can't decode (an unknown extension) with 1009, the one close that steps the hello down.
 * A 1008 at hello can clear up (a stale token, a seat still joining), but a live board's 1008 "policy violation" lost its seat for good.
 */
const CLOSE_STEPS: Readonly<Partial<Record<number, Partial<Record<ClientPhase, CloseStep>>>>> = {
  1008: { connecting: "retry-hello", authenticating: "retry-hello" },
  1009: { authenticating: "step-down" },
};

function terminalCloseCode(closeCode: number): boolean {
  return closeCode === 1008 || closeCode === 1009;
}

export function isSeatEndedClose(phase: ClientPhase, closeCode: number, reason?: string): boolean {
  return phase === "live" && closeCode === 1008 && reason === "policy violation";
}

export function closeStepFor(phase: ClientPhase, closeCode: number): CloseStep {
  return CLOSE_STEPS[closeCode]?.[phase] ?? (terminalCloseCode(closeCode) ? "fail" : "reconnect");
}
