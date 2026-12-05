import { ControlApiError, safeErrorCode } from "./errors.js";
import type { ControlApi, DispatcherLogger, JourneyContext, RelayedEvent } from "./types.js";

type Fields = Record<string, string | number | boolean>;

// A relay sits on the processing path, so a hung API must not hold the invocation past this.
const RELAY_TIMEOUT_MS = 2000;

/**
 * The dispatcher logs to CloudWatch only, so its failure events never reached the log store an operator
 * searches. relayEvent sends one to the API, which logs it through an allowlist as transcription.<event>.
 * It is best effort and after the fact: it never changes a job, an API that predates the route answers 404,
 * and a failed relay costs one warning here. Send only the fields the API's allowlist names.
 */
export async function relayEvent(control: Pick<ControlApi, "relay">, logger: DispatcherLogger, jobId: string, event: RelayedEvent, fields: Fields, context: JourneyContext): Promise<void> {
  if (control.relay === undefined) return;
  try {
    await control.relay({ jobId, event, fields, context, signal: AbortSignal.timeout(RELAY_TIMEOUT_MS) });
  } catch (error) {
    if (error instanceof ControlApiError && error.status === 404) return;
    logger.warn("dispatcher_event_relay_failed", { event, error: safeErrorCode(error) });
  }
}

/** Copies the named fields that are present, under the API's snake_case names. */
export function relayFields(source: Fields, names: Record<string, string>): Fields {
  const fields: Fields = {};
  for (const [from, to] of Object.entries(names)) {
    const value = source[from];
    if (value !== undefined) fields[to] = value;
  }
  return fields;
}
