import type { ClientFailure } from "@q9labsai/chalk-client";
import { useEffect, useRef } from "react";
import type { DeviceAccessStore } from "./store";

/**
 * A join that went ahead without a microphone or camera the browser refused reports it once here, so its card opens at the first refusal
 * instead of leaving the person with a badge and no steps. `retry` is the command that turns that device on.
 * Callers rebuild `retry` on every render and the call re-renders each second, so only a new failure reports again: a repeat would reopen
 * a card the person closed and take focus out of whatever they were typing in.
 */
export function useJoinRefusals(store: DeviceAccessStore, failure: ClientFailure | null, retry: (device: "microphone" | "camera") => Promise<unknown>): void {
  const retryRef = useRef(retry);
  retryRef.current = retry;
  // ast-grep-ignore: chalk.forbid-sdk-use-effect-ts -- [subscription] Report the refusal a join carried, once per failure; nothing to release on cleanup.
  useEffect(() => {
    for (const device of failure?.devices ?? []) void store.report(device, failure as ClientFailure, () => retryRef.current(device), { atJoin: true });
  }, [store, failure]);
}
