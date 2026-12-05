// Generated from contract/webhooks/v1/event.schema.json. Do not edit.
export const webhookEventSchemaV1 = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://chalk.dev/contracts/webhooks/v1/event.schema.json",
  title: "Chalk webhook Event version 1",
  type: "object",
  required: ["id", "event", "api_version", "occurred_at", "tenant_id", "data"],
  properties: {
    id: {
      $ref: "#/$defs/uuid",
    },
    event: {
      type: "string",
    },
    api_version: {
      const: 1,
    },
    occurred_at: {
      $ref: "#/$defs/timestamp",
    },
    tenant_id: {
      $ref: "#/$defs/uuid",
    },
    data: {
      type: "object",
    },
  },
  additionalProperties: true,
  oneOf: [
    {
      $ref: "#/$defs/spaceCreated",
    },
    {
      $ref: "#/$defs/spaceUpdated",
    },
    {
      $ref: "#/$defs/spaceArchived",
    },
    {
      $ref: "#/$defs/spaceRestored",
    },
    {
      $ref: "#/$defs/episodeStarted",
    },
    {
      $ref: "#/$defs/episodeEnded",
    },
    {
      $ref: "#/$defs/participantJoined",
    },
    {
      $ref: "#/$defs/participantLeft",
    },
    {
      $ref: "#/$defs/participantFocusChanged",
    },
    {
      $ref: "#/$defs/focusCompleted",
    },
    {
      $ref: "#/$defs/recordingStarted",
    },
    {
      $ref: "#/$defs/recordingCompleted",
    },
    {
      $ref: "#/$defs/recordingFailed",
    },
    {
      $ref: "#/$defs/recordingDeleted",
    },
    {
      $ref: "#/$defs/transcriptStarted",
    },
    {
      $ref: "#/$defs/transcriptCompleted",
    },
    {
      $ref: "#/$defs/transcriptFailed",
    },
    {
      $ref: "#/$defs/transcriptDeleted",
    },
    {
      $ref: "#/$defs/endpointTest",
    },
  ],
  $defs: {
    uuid: {
      type: "string",
      format: "uuid",
      pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
    },
    recordingID: {
      type: "string",
      format: "uuid",
      pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[45][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
    },
    timestamp: {
      type: "string",
      format: "date-time",
      pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$",
    },
    nullableTimestamp: {
      oneOf: [
        {
          $ref: "#/$defs/timestamp",
        },
        {
          type: "null",
        },
      ],
    },
    nullableUUID: {
      oneOf: [
        {
          $ref: "#/$defs/uuid",
        },
        {
          type: "null",
        },
      ],
    },
    failure: {
      oneOf: [
        {
          type: "null",
        },
        {
          type: "object",
          required: ["code"],
          properties: {
            code: {
              type: "string",
              minLength: 1,
              maxLength: 96,
            },
          },
          additionalProperties: true,
        },
      ],
    },
    spaceObject: {
      type: "object",
      required: ["id", "name", "slug", "media_plane", "created_at", "updated_at"],
      properties: {
        id: {
          $ref: "#/$defs/uuid",
        },
        name: {
          type: "string",
        },
        slug: {
          type: "string",
        },
        media_plane: {
          type: "string",
        },
        archived_at: {
          $ref: "#/$defs/nullableTimestamp",
        },
        created_at: {
          $ref: "#/$defs/timestamp",
        },
        updated_at: {
          $ref: "#/$defs/timestamp",
        },
      },
      additionalProperties: true,
    },
    episodeObject: {
      type: "object",
      required: ["id", "space_id", "status", "started_at", "ended_at", "created_at", "updated_at"],
      properties: {
        id: {
          $ref: "#/$defs/uuid",
        },
        space_id: {
          $ref: "#/$defs/uuid",
        },
        status: {
          enum: ["active", "ended"],
        },
        started_at: {
          $ref: "#/$defs/timestamp",
        },
        ended_at: {
          $ref: "#/$defs/nullableTimestamp",
        },
        created_at: {
          $ref: "#/$defs/timestamp",
        },
        updated_at: {
          $ref: "#/$defs/timestamp",
        },
      },
      additionalProperties: true,
    },
    participantObject: {
      type: "object",
      required: ["id", "identity_id", "space_id", "episode_id", "name", "status", "joined_at", "left_at"],
      properties: {
        id: {
          $ref: "#/$defs/uuid",
        },
        identity_id: {
          $ref: "#/$defs/nullableUUID",
        },
        space_id: {
          $ref: "#/$defs/uuid",
        },
        episode_id: {
          $ref: "#/$defs/uuid",
        },
        name: {
          type: ["string", "null"],
        },
        status: {
          enum: ["active", "left"],
        },
        joined_at: {
          $ref: "#/$defs/timestamp",
        },
        left_at: {
          $ref: "#/$defs/nullableTimestamp",
        },
        reason: {
          enum: ["episode_ended"],
        },
      },
      additionalProperties: true,
    },
    recordingObject: {
      type: "object",
      required: ["id", "space_id", "episode_id", "status", "started_at", "completed_at", "failed_at", "failure", "created_at", "updated_at"],
      properties: {
        id: {
          $ref: "#/$defs/recordingID",
        },
        space_id: {
          $ref: "#/$defs/uuid",
        },
        episode_id: {
          $ref: "#/$defs/uuid",
        },
        status: {
          enum: ["started", "completed", "failed", "deleted"],
        },
        started_at: {
          $ref: "#/$defs/timestamp",
        },
        completed_at: {
          $ref: "#/$defs/nullableTimestamp",
        },
        failed_at: {
          $ref: "#/$defs/nullableTimestamp",
        },
        deleted_at: {
          $ref: "#/$defs/nullableTimestamp",
        },
        failure: {
          $ref: "#/$defs/failure",
        },
        created_at: {
          $ref: "#/$defs/timestamp",
        },
        updated_at: {
          $ref: "#/$defs/timestamp",
        },
      },
      additionalProperties: true,
    },
    transcriptObject: {
      type: "object",
      required: ["id", "recording_id", "space_id", "episode_id", "status", "languages", "started_at", "completed_at", "failed_at", "failure", "created_at", "updated_at"],
      properties: {
        id: {
          $ref: "#/$defs/uuid",
        },
        recording_id: {
          $ref: "#/$defs/recordingID",
        },
        space_id: {
          $ref: "#/$defs/uuid",
        },
        episode_id: {
          $ref: "#/$defs/uuid",
        },
        status: {
          enum: ["started", "completed", "failed", "deleted"],
        },
        languages: {
          type: "array",
          items: {
            type: "string",
          },
          uniqueItems: true,
        },
        started_at: {
          $ref: "#/$defs/timestamp",
        },
        completed_at: {
          $ref: "#/$defs/nullableTimestamp",
        },
        failed_at: {
          $ref: "#/$defs/nullableTimestamp",
        },
        deleted_at: {
          $ref: "#/$defs/nullableTimestamp",
        },
        failure: {
          $ref: "#/$defs/failure",
        },
        created_at: {
          $ref: "#/$defs/timestamp",
        },
        updated_at: {
          $ref: "#/$defs/timestamp",
        },
      },
      additionalProperties: true,
    },
    focusParticipantObject: {
      type: "object",
      required: ["id", "identity_id", "space_id", "episode_id", "app_state", "windowed", "since"],
      properties: {
        id: {
          $ref: "#/$defs/uuid",
        },
        identity_id: {
          $ref: "#/$defs/nullableUUID",
        },
        space_id: {
          $ref: "#/$defs/uuid",
        },
        episode_id: {
          $ref: "#/$defs/uuid",
        },
        app_state: {
          enum: ["active", "inactive", "background"],
        },
        windowed: {
          type: "boolean",
        },
        step_away_reason: {
          type: ["string", "null"],
          enum: ["reading", "notes", "break", null],
        },
        other_tabs_allowed: {
          type: "boolean",
        },
        since: {
          $ref: "#/$defs/timestamp",
        },
      },
      additionalProperties: true,
    },
    spaceData: {
      type: "object",
      required: ["object"],
      properties: {
        object: {
          $ref: "#/$defs/spaceObject",
        },
      },
      additionalProperties: true,
    },
    spaceUpdatedData: {
      type: "object",
      required: ["object", "changed_fields"],
      properties: {
        object: {
          $ref: "#/$defs/spaceObject",
        },
        changed_fields: {
          type: "array",
          minItems: 1,
          uniqueItems: true,
          items: {
            type: "string",
            enum: ["admission_policy", "default_episode_duration_seconds", "linger_window_seconds", "maximum_episode_duration_seconds", "media_plane", "metadata", "name", "recording_policy", "recurring_policy", "slug", "transcript_language", "transcription_policy"],
          },
        },
      },
      additionalProperties: true,
    },
    episodeData: {
      type: "object",
      required: ["object"],
      properties: {
        object: {
          $ref: "#/$defs/episodeObject",
        },
      },
      additionalProperties: true,
    },
    participantData: {
      type: "object",
      required: ["object"],
      properties: {
        object: {
          $ref: "#/$defs/participantObject",
        },
      },
      additionalProperties: true,
    },
    focusParticipantData: {
      type: "object",
      required: ["object"],
      properties: {
        object: {
          $ref: "#/$defs/focusParticipantObject",
        },
      },
      additionalProperties: true,
    },
    recordingData: {
      type: "object",
      required: ["object"],
      properties: {
        object: {
          $ref: "#/$defs/recordingObject",
        },
      },
      additionalProperties: true,
    },
    transcriptData: {
      type: "object",
      required: ["object"],
      properties: {
        object: {
          $ref: "#/$defs/transcriptObject",
        },
      },
      additionalProperties: true,
    },
    spaceCreated: {
      $ref: "#/$defs/spaceCreatedShape",
    },
    spaceCreatedShape: {
      properties: {
        event: {
          const: "space.created",
        },
        data: {
          $ref: "#/$defs/spaceData",
        },
      },
    },
    spaceUpdated: {
      properties: {
        event: {
          const: "space.updated",
        },
        data: {
          $ref: "#/$defs/spaceUpdatedData",
        },
      },
    },
    spaceArchived: {
      properties: {
        event: {
          const: "space.archived",
        },
        data: {
          allOf: [
            {
              $ref: "#/$defs/spaceData",
            },
            {
              properties: {
                object: {
                  required: ["archived_at"],
                  properties: {
                    archived_at: {
                      $ref: "#/$defs/timestamp",
                    },
                  },
                },
              },
            },
          ],
        },
      },
    },
    spaceRestored: {
      properties: {
        event: {
          const: "space.restored",
        },
        data: {
          $ref: "#/$defs/spaceData",
        },
      },
    },
    episodeStarted: {
      properties: {
        event: {
          const: "episode.started",
        },
        data: {
          allOf: [
            {
              $ref: "#/$defs/episodeData",
            },
            {
              properties: {
                object: {
                  properties: {
                    status: {
                      const: "active",
                    },
                    ended_at: {
                      type: "null",
                    },
                  },
                },
              },
            },
          ],
        },
      },
    },
    episodeEnded: {
      properties: {
        event: {
          const: "episode.ended",
        },
        data: {
          allOf: [
            {
              $ref: "#/$defs/episodeData",
            },
            {
              properties: {
                object: {
                  properties: {
                    status: {
                      const: "ended",
                    },
                    ended_at: {
                      $ref: "#/$defs/timestamp",
                    },
                  },
                },
              },
            },
          ],
        },
      },
    },
    participantJoined: {
      properties: {
        event: {
          const: "participant.joined",
        },
        data: {
          allOf: [
            {
              $ref: "#/$defs/participantData",
            },
            {
              properties: {
                object: {
                  properties: {
                    status: {
                      const: "active",
                    },
                    left_at: {
                      type: "null",
                    },
                  },
                },
              },
            },
          ],
        },
      },
    },
    participantLeft: {
      properties: {
        event: {
          const: "participant.left",
        },
        data: {
          allOf: [
            {
              $ref: "#/$defs/participantData",
            },
            {
              properties: {
                object: {
                  properties: {
                    status: {
                      const: "left",
                    },
                    left_at: {
                      $ref: "#/$defs/timestamp",
                    },
                  },
                },
              },
            },
          ],
        },
      },
    },
    participantFocusChanged: {
      properties: {
        event: {
          const: "participant.focus_changed",
        },
        data: {
          $ref: "#/$defs/focusParticipantData",
        },
      },
    },
    focusCompleted: {
      properties: {
        event: {
          const: "focus.completed",
        },
        data: {
          $ref: "#/$defs/episodeData",
        },
      },
    },
    recordingStarted: {
      properties: {
        event: {
          const: "recording.started",
        },
        data: {
          allOf: [
            {
              $ref: "#/$defs/recordingData",
            },
            {
              properties: {
                object: {
                  properties: {
                    status: {
                      const: "started",
                    },
                    completed_at: {
                      type: "null",
                    },
                    failed_at: {
                      type: "null",
                    },
                    deleted_at: {
                      type: "null",
                    },
                    failure: {
                      type: "null",
                    },
                  },
                },
              },
            },
          ],
        },
      },
    },
    recordingCompleted: {
      properties: {
        event: {
          const: "recording.completed",
        },
        data: {
          allOf: [
            {
              $ref: "#/$defs/recordingData",
            },
            {
              properties: {
                object: {
                  properties: {
                    status: {
                      const: "completed",
                    },
                    completed_at: {
                      $ref: "#/$defs/timestamp",
                    },
                    failed_at: {
                      type: "null",
                    },
                    deleted_at: {
                      type: "null",
                    },
                    failure: {
                      type: "null",
                    },
                  },
                },
              },
            },
          ],
        },
      },
    },
    recordingFailed: {
      properties: {
        event: {
          const: "recording.failed",
        },
        data: {
          allOf: [
            {
              $ref: "#/$defs/recordingData",
            },
            {
              properties: {
                object: {
                  properties: {
                    status: {
                      const: "failed",
                    },
                    completed_at: {
                      type: "null",
                    },
                    failed_at: {
                      $ref: "#/$defs/timestamp",
                    },
                    deleted_at: {
                      type: "null",
                    },
                    failure: {
                      type: "object",
                    },
                  },
                },
              },
            },
          ],
        },
      },
    },
    recordingDeleted: {
      properties: {
        event: {
          const: "recording.deleted",
        },
        data: {
          allOf: [
            {
              $ref: "#/$defs/recordingData",
            },
            {
              properties: {
                object: {
                  required: ["deleted_at"],
                  properties: {
                    status: {
                      const: "deleted",
                    },
                    completed_at: {
                      type: "null",
                    },
                    failed_at: {
                      type: "null",
                    },
                    deleted_at: {
                      $ref: "#/$defs/timestamp",
                    },
                    failure: {
                      type: "null",
                    },
                  },
                },
              },
            },
          ],
        },
      },
    },
    transcriptStarted: {
      properties: {
        event: {
          const: "transcript.started",
        },
        data: {
          allOf: [
            {
              $ref: "#/$defs/transcriptData",
            },
            {
              properties: {
                object: {
                  properties: {
                    status: {
                      const: "started",
                    },
                    completed_at: {
                      type: "null",
                    },
                    failed_at: {
                      type: "null",
                    },
                    deleted_at: {
                      type: "null",
                    },
                    failure: {
                      type: "null",
                    },
                  },
                },
              },
            },
          ],
        },
      },
    },
    transcriptCompleted: {
      properties: {
        event: {
          const: "transcript.completed",
        },
        data: {
          allOf: [
            {
              $ref: "#/$defs/transcriptData",
            },
            {
              properties: {
                object: {
                  properties: {
                    status: {
                      const: "completed",
                    },
                    completed_at: {
                      $ref: "#/$defs/timestamp",
                    },
                    failed_at: {
                      type: "null",
                    },
                    deleted_at: {
                      type: "null",
                    },
                    failure: {
                      type: "null",
                    },
                  },
                },
              },
            },
          ],
        },
      },
    },
    transcriptFailed: {
      properties: {
        event: {
          const: "transcript.failed",
        },
        data: {
          allOf: [
            {
              $ref: "#/$defs/transcriptData",
            },
            {
              properties: {
                object: {
                  properties: {
                    status: {
                      const: "failed",
                    },
                    completed_at: {
                      type: "null",
                    },
                    failed_at: {
                      $ref: "#/$defs/timestamp",
                    },
                    deleted_at: {
                      type: "null",
                    },
                    failure: {
                      type: "object",
                    },
                  },
                },
              },
            },
          ],
        },
      },
    },
    transcriptDeleted: {
      properties: {
        event: {
          const: "transcript.deleted",
        },
        data: {
          allOf: [
            {
              $ref: "#/$defs/transcriptData",
            },
            {
              properties: {
                object: {
                  required: ["deleted_at"],
                  properties: {
                    status: {
                      const: "deleted",
                    },
                    completed_at: {
                      type: "null",
                    },
                    failed_at: {
                      type: "null",
                    },
                    deleted_at: {
                      $ref: "#/$defs/timestamp",
                    },
                    failure: {
                      type: "null",
                    },
                  },
                },
              },
            },
          ],
        },
      },
    },
    endpointTest: {
      properties: {
        event: {
          const: "endpoint.test",
        },
        data: {
          type: "object",
          required: ["object"],
          properties: {
            object: {
              type: "object",
              required: ["endpoint_id"],
              properties: {
                endpoint_id: {
                  $ref: "#/$defs/uuid",
                },
              },
              additionalProperties: true,
            },
          },
          additionalProperties: true,
        },
      },
    },
  },
} as const;

export const knownWebhookEventNamesV1 = [
  "space.created",
  "space.updated",
  "space.archived",
  "space.restored",
  "episode.started",
  "episode.ended",
  "participant.joined",
  "participant.left",
  "participant.focus_changed",
  "focus.completed",
  "recording.started",
  "recording.completed",
  "recording.failed",
  "recording.deleted",
  "transcript.started",
  "transcript.completed",
  "transcript.failed",
  "transcript.deleted",
  "endpoint.test",
] as const;
export type KnownWebhookEventNameV1 = (typeof knownWebhookEventNamesV1)[number];

type JsonObject = Readonly<Record<string, unknown>>;
type Defs = typeof webhookEventSchemaV1.$defs;
type RefName<Ref extends string> = Ref extends `#/$defs/${infer Name}` ? Name : never;
type ResolveRef<Ref extends string> = RefName<Ref> extends keyof Defs ? SchemaType<Defs[RefName<Ref>]> : unknown;
type RequiredKeys<Schema> = Schema extends { readonly required: readonly (infer Key extends string)[] } ? Key : never;
type PropertiesType<Schema extends { readonly properties: Readonly<Record<string, unknown>> }> = { readonly [Key in keyof Schema["properties"] as Key extends RequiredKeys<Schema> ? Key : never]-?: SchemaType<Schema["properties"][Key]> } & {
  readonly [Key in keyof Schema["properties"] as Key extends RequiredKeys<Schema> ? never : Key]?: SchemaType<Schema["properties"][Key]>;
} & JsonObject;
type TypeName<Value> = Value extends "string" ? string : Value extends "number" | "integer" ? number : Value extends "boolean" ? boolean : Value extends "null" ? null : Value extends "array" ? readonly unknown[] : Value extends "object" ? JsonObject : unknown;
// A string enum also admits values added after this SDK version; (string & {}) keeps completion for the known ones.
type OpenEnum<Value> = [Exclude<Value, string | null>] extends [never] ? Value | (string & {}) : Value;
type TypeNames<Values> = Values extends readonly (infer Value)[] ? TypeName<Value> : TypeName<Values>;
type SchemaBase<Schema> = Schema extends { readonly $ref: infer Ref extends string }
  ? ResolveRef<Ref>
  : Schema extends { readonly const: infer Value }
    ? Value
    : Schema extends { readonly enum: readonly (infer Value)[] }
      ? OpenEnum<Value>
      : Schema extends { readonly properties: Readonly<Record<string, unknown>> }
        ? PropertiesType<Schema>
        : Schema extends { readonly type: "array"; readonly items: infer Item }
          ? readonly SchemaType<Item>[]
          : Schema extends { readonly type: infer Type }
            ? TypeNames<Type>
            : unknown;
type SchemaBranches<Schema> = Schema extends { readonly oneOf: readonly (infer Branch)[] } ? SchemaType<Branch> : unknown;
type SchemaAllOf<Schema> = Schema extends { readonly allOf: readonly [infer First, ...infer Rest] } ? SchemaType<First> & SchemaAllOf<{ readonly allOf: Rest }> : unknown;
export type SchemaType<Schema> = SchemaBase<Schema> & SchemaBranches<Schema> & SchemaAllOf<Schema>;

export type KnownWebhookEventV1 = SchemaType<typeof webhookEventSchemaV1>;
export type SpaceWebhookEvent = Extract<KnownWebhookEventV1, { readonly event: `space.${string}` }>;
export type ParticipantWebhookEvent = Extract<KnownWebhookEventV1, { readonly event: `participant.${string}` }>;
export type RecordingWebhookEvent = Extract<KnownWebhookEventV1, { readonly event: `recording.${string}` }>;
export type TranscriptWebhookEvent = Extract<KnownWebhookEventV1, { readonly event: `transcript.${string}` }>;
export type EndpointTestWebhookEvent = Extract<KnownWebhookEventV1, { readonly event: "endpoint.test" }>;
