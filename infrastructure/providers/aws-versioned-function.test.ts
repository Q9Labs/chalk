import assert from "node:assert/strict";
import { test } from "node:test";
import * as Alchemy from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import type { CreatedResourceState, CreatingResourceState } from "alchemy/State/ResourceState";
import { inMemoryState } from "alchemy/State";
import * as Credentials from "@distilled.cloud/aws/Credentials";
import { Region } from "@distilled.cloud/aws/Region";
import { Endpoint } from "@distilled.cloud/aws/Endpoint";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Schema from "effect/Schema";
import { VersionedFunction, functionProvider, isRecoverableReleaseDrift, requireRunOwnedFunction, type FunctionProps } from "./aws-versioned-function.ts";
import { clearStage } from "../releases/cleanup.ts";
import { refusalMessages } from "../releases/failure.ts";

const name = "chalk-nightly-test-transcription-dispatcher";
const props: FunctionProps = {
  functionName: name,
  description: "proof",
  role: "arn:aws:iam::000000000000:role/test",
  runtime: "nodejs22.x",
  handler: "index.handler",
  architectures: ["arm64"],
  code: { bucket: "test-artifacts", key: "proof.zip", version: "immutable-version", sha256: "checksum" },
  timeout: 30,
  memorySize: 512,
  reservedConcurrency: 2,
  ephemeralStorageSize: 512,
  environment: Redacted.make({ TEST: "value", ANOTHER: "value" }),
  tracingMode: "Active",
  eventInvokeConfig: { maximumEventAge: 60, maximumRetryAttempts: 0, onFailure: "arn:queue" },
  tags: { chalk_environment: "nightly-test" },
};
const ownerTag = "alchemy:instance";
const functionConfig = {
  FunctionName: name,
  FunctionArn: `arn:aws:lambda:ap-southeast-1:000000000000:function:${name}`,
  Description: props.description,
  Role: props.role,
  Runtime: props.runtime,
  Handler: props.handler,
  Architectures: [...props.architectures],
  Timeout: props.timeout,
  MemorySize: props.memorySize,
  EphemeralStorage: { Size: props.ephemeralStorageSize },
  // Lambda does not return variables in the order they were sent.
  Environment: { Variables: Object.fromEntries(Object.entries(Redacted.value(props.environment)).reverse()) },
  TracingConfig: { Mode: "Active" },
  Version: "$LATEST",
  CodeSha256: props.code.sha256,
  State: "Active",
  LastUpdateStatus: "Successful",
};
const invokeConfig = { MaximumEventAgeInSeconds: 60, MaximumRetryAttempts: 0, DestinationConfig: { OnFailure: { Destination: "arn:queue" } } };

// The fake AWS HTTP boundary. `existing` is a complete function another run left behind. `tagsFrom` is
// where tags can be read: GetFunction, only ListTags (GetFunction answers with `TagsError`, as AWS
// documents), or nowhere.
type TagsFrom = "get" | "list" | "nowhere";
function fakeLambda(options: { readonly existing?: Record<string, string>; readonly crashAt?: string | undefined; readonly tagsFrom?: TagsFrom }) {
  let tagsFrom: TagsFrom = options.tagsFrom ?? "get";
  let live = options.existing !== undefined;
  let tags: Record<string, string> = { ...options.existing };
  let invokeConfigured = live;
  let concurrencyConfigured = live;
  let deletes = 0;
  let crashed = false;
  const creates: Schema.MutableJson[] = [];
  const json = (request: Parameters<typeof HttpClientResponse.fromWeb>[0], body: Schema.MutableJson, status = 200, errorType?: string) =>
    HttpClientResponse.fromWeb(request, new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...(errorType ? { "x-amzn-errortype": errorType } : {}) } }));
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      if (!crashed && options.crashAt !== undefined && request.method === "PUT" && url.pathname.endsWith(`/${options.crashAt}`)) {
        crashed = true;
        throw new Error("simulated interruption after allocation");
      }
      if (request.method === "POST" && url.pathname === "/2015-03-31/functions") {
        if (live) return json(request, { __type: "ResourceConflictException", message: "Function already exist" }, 409, "ResourceConflictException");
        assert.equal(request.body._tag, "Uint8Array");
        if (request.body._tag !== "Uint8Array") throw new Error("Expected JSON request");
        const created = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.MutableJson))(new TextDecoder().decode(request.body.body));
        creates.push(created);
        tags = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.String))(Schema.decodeUnknownSync(Schema.Struct({ Tags: Schema.Record(Schema.String, Schema.String) }))(created).Tags);
        live = true;
        return json(request, functionConfig);
      }
      if (request.method === "DELETE") {
        live = false;
        deletes++;
        return json(request, {});
      }
      if (!live) return json(request, { __type: "ResourceNotFoundException", message: "Missing test function" }, 404, "ResourceNotFoundException");
      if (url.pathname.startsWith("/2017-03-31/tags/")) return tagsFrom === "nowhere" ? json(request, { __type: "AccessDeniedException", message: "no lambda:ListTags" }, 403, "AccessDeniedException") : json(request, { Tags: tags });
      if (url.pathname.endsWith("/configuration")) return json(request, functionConfig);
      if (url.pathname.endsWith("/event-invoke-config")) {
        if (request.method === "PUT") invokeConfigured = true;
        if (invokeConfigured) return json(request, invokeConfig);
        return json(request, { __type: "ResourceNotFoundException", message: "Invocation policy not installed" }, 404, "ResourceNotFoundException");
      }
      if (url.pathname.endsWith("/concurrency")) {
        concurrencyConfigured = true;
        return json(request, { ReservedConcurrentExecutions: 2 });
      }
      const tagsField = tagsFrom === "get" ? { Tags: tags } : { TagsError: { ErrorCode: "AccessDeniedException", Message: "tags unavailable" } };
      return json(request, { Configuration: functionConfig, ...(concurrencyConfigured ? { Concurrency: { ReservedConcurrentExecutions: 2 } } : {}), ...tagsField });
    }),
  );
  const layer = Layer.mergeAll(
    Layer.succeed(HttpClient.HttpClient, client),
    Layer.succeed(Region, Effect.succeed("ap-southeast-1")),
    Layer.succeed(Endpoint, Effect.undefined),
    Credentials.fromCredentials({ accessKeyId: Redacted.make("test"), secretAccessKey: Redacted.make("test") }, "ap-southeast-1"),
  );
  return { layer, creates, deletes: () => deletes, isLive: () => live, tags: () => tags, readTagsFrom: (next: TagsFrom) => (tagsFrom = next) };
}

// The function's role is an upstream output, as in the real stack. Its plan-time props
// are unresolved, so the engine defers the ownership check until apply.
interface TestRole extends Resource<"Test.ExecutionRole", { name: string }, { arn: string }> {}
const TestRole = Resource<TestRole>("Test.ExecutionRole");
const roleProvider = Provider.succeed(TestRole, {
  read: () => Effect.undefined,
  reconcile: ({ news }) => Effect.succeed({ arn: `arn:aws:iam::000000000000:role/${news.name}` }),
  delete: () => Effect.void,
});
const stackFor = (clients: Layer.Layer<HttpClient.HttpClient | Region | Endpoint | Credentials.Credentials>, state = inMemoryState()) =>
  Alchemy.Stack(
    "test-function",
    { providers: Layer.mergeAll(functionProvider.pipe(Layer.provideMerge(clients)), roleProvider), state },
    Effect.gen(function* () {
      const role = yield* TestRole("Role", { name: "test" });
      yield* VersionedFunction("Function", { ...props, role: role.arn });
      return { ready: true };
    }),
  );
const destroyTwice = (stack: ReturnType<typeof stackFor>) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 2; attempt++) yield* clearStage(yield* Alchemist.plan({ stack, stage: "nightly-test", operation: "destroy" }));
  });


const releaseProps = (release: string, sha: string): FunctionProps => ({
  ...props,
  description: `proof (${release})`,
  code: { ...props.code, key: `proof-${release}.zip`, version: `${release}-version`, sha256: sha },
  environment: Redacted.make({ ...Redacted.value(props.environment), CHALK_RELEASE_ID: release, CHALK_CONFIG_DIGEST: `config-${release}`, CHALK_RELEASE_MANIFEST_DIGEST: `manifest-${release}` }),
  tags: { ...props.tags, chalk_release_id: release, chalk_config_digest: `config-${release}`, chalk_release_manifest_digest: `manifest-${release}` },
});
const functionAttr = (live: FunctionProps) => ({
  functionName: live.functionName,
  functionArn: functionConfig.FunctionArn,
  codeSha256: live.code.sha256,
  version: "$LATEST",
  configuration: { ...live, code: undefined },
});

test("tagged partial release drift is recoverable, unrelated live drift is not", () => {
  const oldRelease = releaseProps("release-old", "old-sha");
  const newRelease = releaseProps("release-new", "new-sha");
  const persisted = functionAttr(oldRelease);
  const partial = functionAttr(newRelease);
  assert.equal(isRecoverableReleaseDrift(persisted, partial), true);
  assert.equal(isRecoverableReleaseDrift(persisted, functionAttr(oldRelease)), false);
  for (const mutate of [
    (live: ReturnType<typeof functionAttr>) => {
      live.configuration.memorySize = 1024;
    },
    (live: ReturnType<typeof functionAttr>) => {
      live.configuration.timeout = 31;
    },
    (live: ReturnType<typeof functionAttr>) => {
      live.configuration.tags = { ...live.configuration.tags, chalk_environment: "manual" };
    },
    (live: ReturnType<typeof functionAttr>) => {
      live.configuration.environment = Redacted.make({ ...Redacted.value(live.configuration.environment), CONTROL_API_BASE_URL: "https://manual.example" });
    },
  ]) {
    const live = functionAttr(newRelease);
    mutate(live);
    assert.equal(isRecoverableReleaseDrift(persisted, live), false);
  }
});

test("only run-scoped ephemeral function names can be created or deleted", () => {
  assert.doesNotThrow(() => requireRunOwnedFunction("nightly-test", name));
  for (const stage of ["nightly", "production", "nightly-other"]) assert.throws(() => requireRunOwnedFunction(stage, name));
});
for (const crash of ["none", "concurrency", "event-invoke-config"])
  test(`native engine cleans run-owned Lambda after ${crash === "none" ? "exact versioned creation" : `interruption before ${crash}`}`, async () => {
    const aws = fakeLambda({ crashAt: crash === "none" ? undefined : crash });
    const state: Parameters<typeof inMemoryState>[0] = {};
    const stack = stackFor(aws.layer, inMemoryState(state));
    await Effect.runPromise(
      Effect.gen(function* () {
        const plan = yield* Alchemist.plan({ stack, stage: "nightly-test", operation: "deploy" });
        const applied = yield* Effect.exit(Alchemist.apply(plan));
        assert.equal(applied._tag, crash === "none" ? "Success" : "Failure");
        assert.equal(aws.isLive(), true);
        const row = state["test-function"]?.["nightly-test"]?.Function;
        assert.ok(row, "the instance ID is persisted before the function is created");
        assert.equal(aws.tags()[ownerTag], row.instanceId, "the persisted instance ID is the tag on the function");
        yield* destroyTwice(stack);
      }).pipe(Effect.provide(Alchemist.layer()), Effect.scoped),
    );
    assert.equal(aws.isLive(), false);
    assert.equal(aws.deletes(), 1);
    assert.equal(aws.creates.length, 1);
    assert.deepEqual(aws.creates[0], {
      FunctionName: name,
      Description: props.description,
      Role: props.role,
      Runtime: props.runtime,
      Handler: props.handler,
      Architectures: [...props.architectures],
      Code: { S3Bucket: props.code.bucket, S3Key: props.code.key, S3ObjectVersion: props.code.version },
      Publish: false,
      Timeout: props.timeout,
      MemorySize: props.memorySize,
      EphemeralStorage: { Size: props.ephemeralStorageSize },
      Environment: { Variables: Redacted.value(props.environment) },
      TracingConfig: { Mode: props.tracingMode },
      Tags: { ...props.tags, [ownerTag]: aws.tags()[ownerTag] ?? "" },
    });
  });

test("an interrupted create retries an owned existing Lambda without creating a duplicate", async () => {
  const aws = fakeLambda({ crashAt: "concurrency" });
  const state: Parameters<typeof inMemoryState>[0] = {};
  const stack = stackFor(aws.layer, inMemoryState(state));
  await Effect.runPromise(
    Effect.gen(function* () {
      const first = yield* Alchemist.plan({ stack, stage: "nightly-test", operation: "deploy" });
      const interrupted = yield* Effect.exit(Alchemist.apply(first));
      assert.equal(interrupted._tag, "Failure");
      assert.equal(aws.isLive(), true);
      const row = state["test-function"]?.["nightly-test"]?.Function;
      assert.equal(row?.status, "creating");
      const retry = yield* Alchemist.plan({ stack, stage: "nightly-test", operation: "deploy" });
      yield* Alchemist.apply(retry);
    }).pipe(Effect.provide(Alchemist.layer()), Effect.scoped),
  );
  assert.equal(aws.creates.length, 1);
  assert.equal(aws.isLive(), true);
});

// A complete, compatible function with this name already exists and is empty in state: another
// run, a crashed run, anything. The first run on this stage must neither claim nor delete it.
for (const [label, existing] of [
  ["no ownership tag", props.tags],
  ["another run's ownership tag", { ...props.tags, [ownerTag]: "another-run" }],
] as const)
  test(`a pre-existing function with ${label} is refused and survives plan, failed apply and cleanup`, async () => {
    const aws = fakeLambda({ existing });
    const state: Parameters<typeof inMemoryState>[0] = {};
    const stack = stackFor(aws.layer, inMemoryState(state));
    await Effect.runPromise(
      Effect.gen(function* () {
        const applied = yield* Effect.exit(Effect.flatMap(Alchemist.plan({ stack, stage: "nightly-test", operation: "deploy" }), Alchemist.apply));
        assert.ok(Exit.isFailure(applied));
        assert.match(Cause.pretty(applied.cause), /OwnedBySomeoneElse/);
        yield* destroyTwice(stack);
      }).pipe(Effect.provide(Alchemist.layer()), Effect.scoped),
    );
    assert.equal(aws.creates.length, 0);
    assert.equal(aws.deletes(), 0);
    assert.equal(aws.isLive(), true);
    assert.deepEqual(aws.tags(), existing);
    assert.deepEqual(Object.keys(state["test-function"]?.["nightly-test"] ?? {}), []);
  });

test("a recorded function whose tag is not this run's is never deleted", async () => {
  const aws = fakeLambda({ existing: { ...props.tags, [ownerTag]: "another-run" } });
  const row: CreatedResourceState = {
    status: "created",
    resourceType: VersionedFunction.Type,
    logicalId: "Function",
    fqn: "Function",
    instanceId: "this-run",
    namespace: undefined,
    providerVersion: 0,
    props,
    attr: { functionName: name, functionArn: functionConfig.FunctionArn, codeSha256: props.code.sha256, version: "$LATEST", configuration: { ...props, code: undefined } },
    bindings: [],
    downstream: [],
  };
  const stack = stackFor(aws.layer, inMemoryState({ "test-function": { "nightly-test": { Function: row } } }));
  const cleaned = await Effect.runPromiseExit(
    Effect.gen(function* () {
      yield* clearStage(yield* Alchemist.plan({ stack, stage: "nightly-test", operation: "destroy" }));
    }).pipe(Effect.provide(Alchemist.layer()), Effect.scoped),
  );
  assert.equal(cleaned._tag, "Failure");
  assert.equal(aws.deletes(), 0);
  assert.equal(aws.isLive(), true);
});

// A crash after CreateFunction leaves a `creating` checkpoint with no attributes. The function is this
// run's, but GetFunction answers without tags. Unreadable ownership is not foreign ownership.
const interruptedCreate = (): CreatingResourceState => ({
  status: "creating",
  resourceType: VersionedFunction.Type,
  logicalId: "Function",
  fqn: "Function",
  instanceId: "this-run",
  namespace: undefined,
  providerVersion: 0,
  props,
  bindings: [],
  downstream: [],
});
const interruptedState = () => ({ "test-function": { "nightly-test": { Function: interruptedCreate() } } });
const ours = { ...props.tags, [ownerTag]: "this-run" };

test("an interrupted create whose tags GetFunction cannot return is recovered through ListTags and deleted", async () => {
  const aws = fakeLambda({ existing: ours, tagsFrom: "list" });
  const state: Parameters<typeof inMemoryState>[0] = interruptedState();
  await Effect.runPromise(destroyTwice(stackFor(aws.layer, inMemoryState(state))).pipe(Effect.provide(Alchemist.layer()), Effect.scoped));
  assert.equal(aws.deletes(), 1);
  assert.equal(aws.isLive(), false);
  assert.deepEqual(Object.keys(state["test-function"]?.["nightly-test"] ?? {}), []);
});

test("an interrupted create whose tags cannot be read at all fails with a typed refusal, keeps the checkpoint and deletes nothing", async () => {
  const aws = fakeLambda({ existing: ours, tagsFrom: "nowhere" });
  const state: Parameters<typeof inMemoryState>[0] = interruptedState();
  const stack = stackFor(aws.layer, inMemoryState(state));
  const exit = await Effect.runPromiseExit(destroyTwice(stack).pipe(Effect.provide(Alchemist.layer()), Effect.scoped));
  assert.ok(Exit.isFailure(exit));
  assert.match(refusalMessages(exit.cause).join(), /cannot be read/, "a typed failure, not a defect: the engine discards the checkpoint on a recovery defect");
  assert.equal(aws.deletes(), 0);
  assert.equal(aws.isLive(), true);
  assert.equal(state["test-function"]?.["nightly-test"]?.Function?.status, "creating");
  // Once the tags can be read again, the same checkpoint finishes the cleanup.
  aws.readTagsFrom("get");
  await Effect.runPromise(destroyTwice(stack).pipe(Effect.provide(Alchemist.layer()), Effect.scoped));
  assert.equal(aws.deletes(), 1);
  assert.equal(aws.isLive(), false);
});

test("a release update writes identity tags before configuration and code", async () => {
  const oldRelease = releaseProps("release-old", "b2b2");
  const newRelease = releaseProps("release-new", "c3c3");
  const calls: string[] = [];
  let revision = 1;
  let configuration: Record<string, unknown> = {
    ...functionConfig,
    LastUpdateStatus: "Failed",
    Description: oldRelease.description,
    Timeout: oldRelease.timeout,
    MemorySize: oldRelease.memorySize,
    Environment: { Variables: Redacted.value(oldRelease.environment) },
    CodeSha256: oldRelease.code.sha256,
    RevisionId: String(revision),
  };
  let tags: Record<string, string> = { ...oldRelease.tags };
  const respond = (request: Parameters<typeof HttpClientResponse.fromWeb>[0], body: Schema.MutableJson, status = 200, errorType?: string) =>
    HttpClientResponse.fromWeb(request, new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...(errorType ? { "x-amzn-errortype": errorType } : {}) } }));
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      const sent = request.body._tag === "Uint8Array" ? Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))(new TextDecoder().decode(request.body.body)) : {};
      if (url.pathname.startsWith("/2017-03-31/tags/")) {
        if (request.method === "POST") {
          calls.push("tag");
          tags = { ...tags, ...Schema.decodeUnknownSync(Schema.Struct({ Tags: Schema.Record(Schema.String, Schema.String) }))(sent).Tags };
        } else if (request.method === "DELETE") calls.push("untag");
        return respond(request, {});
      }
      if (url.pathname.endsWith("/event-invoke-config")) {
        if (request.method === "PUT") calls.push("event-invoke-config");
        return respond(request, invokeConfig);
      }
      if (url.pathname.endsWith("/concurrency")) {
        if (request.method === "PUT") calls.push("concurrency");
        return respond(request, { ReservedConcurrentExecutions: oldRelease.reservedConcurrency });
      }
      if (url.pathname.endsWith("/code") && request.method === "PUT") {
        calls.push("code");
        revision++;
        configuration = { ...configuration, CodeSha256: newRelease.code.sha256, RevisionId: String(revision), LastUpdateStatus: "Successful" };
        return respond(request, configuration as Schema.MutableJson);
      }
      if (url.pathname.endsWith("/configuration")) {
        if (request.method === "PUT") {
          calls.push("configuration");
          revision++;
          configuration = {
            ...configuration,
            Description: newRelease.description,
            Timeout: newRelease.timeout,
            MemorySize: newRelease.memorySize,
            Environment: { Variables: Redacted.value(newRelease.environment) },
            RevisionId: String(revision),
            LastUpdateStatus: "Successful",
          };
        }
        return respond(request, configuration as Schema.MutableJson);
      }
      if (url.pathname.endsWith(`/functions/${name}`) && request.method === "GET") {
        return respond(request, { Configuration: configuration, Concurrency: { ReservedConcurrentExecutions: oldRelease.reservedConcurrency }, Tags: tags } as Schema.MutableJson);
      }
      return respond(request, { message: `unexpected ${request.method} ${url.pathname}` }, 500);
    }),
  );
  const clients = Layer.mergeAll(
    Layer.succeed(HttpClient.HttpClient, client),
    Layer.succeed(Region, Effect.succeed("ap-southeast-1")),
    Layer.succeed(Endpoint, Effect.undefined),
    Credentials.fromCredentials({ accessKeyId: Redacted.make("test"), secretAccessKey: Redacted.make("test") }, "ap-southeast-1"),
  );
  const row: CreatedResourceState = {
    status: "created",
    resourceType: VersionedFunction.Type,
    logicalId: "Function",
    fqn: "Function",
    instanceId: "production-function",
    namespace: undefined,
    providerVersion: 0,
    props: oldRelease,
    attr: { functionName: name, functionArn: functionConfig.FunctionArn, codeSha256: oldRelease.code.sha256, version: "$LATEST", configuration: { ...oldRelease, code: undefined } },
    bindings: [],
    downstream: [],
  };
  const state = inMemoryState({ "test-function": { production: { Function: row } } });
  const providers = Layer.mergeAll(functionProvider.pipe(Layer.provideMerge(clients)), roleProvider);
  const stack = Alchemy.Stack(
    "test-function",
    { providers, state },
    Effect.gen(function* () {
      const role = yield* TestRole("Role", { name: "test" });
      yield* VersionedFunction("Function", { ...newRelease, role: role.arn });
      return { ready: true };
    }),
  );
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* Alchemist.apply(yield* Alchemist.plan({ stack, stage: "production", operation: "deploy" }));
    }).pipe(Effect.provide(Alchemist.layer()), Effect.scoped),
  );
  assert.deepEqual(calls.slice(0, 3), ["tag", "configuration", "code"]);
  assert.equal((configuration.Environment as { Variables: Record<string, string> }).Variables.CHALK_RELEASE_ID, "release-new");
  assert.equal(configuration.CodeSha256, newRelease.code.sha256);
});
