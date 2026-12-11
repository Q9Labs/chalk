import type { V1ControlState } from "./v1-types";

/** The hello a Sync socket opens with: its access token, trace context, where the control stream resumes, and any collaboration extension. */
export function v1Hello<Extension>(token: string, control: V1ControlState | null, traceparent: string | undefined, baggage: string | undefined, extension: Extension | null = null) {
  return {
    type: "hello",
    protocol: 1,
    ...(traceparent ? { traceparent } : {}),
    ...(baggage ? { baggage } : {}),
    token,
    streams: {
      control: { cursor: control && { revision: control.revision, state_schema_version: control.stateSchemaVersion, state_digest: control.stateDigest } },
      media: { cursor: null },
      presence: { cursor: null },
      requests: { cursor: null },
    },
    ...(extension ? { extensions: [extension] } : {}),
  } as const;
}
