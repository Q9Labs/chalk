import { type JsonSchema, Schema } from "effect";
import type { SpaceClient } from "../space-client/types";
import type { V1SyncClient } from "../sync/v1-client";
import type { AgentCard, AgentCardBlock, AgentCardInput, AgentCardResponse, AgentCardSendResult, AgentPrivateSendResult, AgentsSnapshot } from "./types";

/**
 * The surface a managed voice agent (Ultravox, Cartesia and the like) drives as tools. The worker that holds the Chalk
 * connection serves these over HTTP; the model never sees a Chalk credential, only these narrow calls.
 */
export type AgentToolsHost = {
  readonly snapshot: () => AgentsSnapshot;
  readonly participants: () => readonly { readonly participantId: string; readonly displayName: string }[];
  readonly selfParticipantId: () => string | null;
  readonly sendCard: (card: AgentCardInput) => Promise<AgentCardSendResult>;
  readonly sendPrivate: (input: { readonly toParticipantId: string; readonly text: string }) => Promise<AgentPrivateSendResult>;
};

export type AgentToolDefinition = { readonly name: AgentToolName; readonly description: string; readonly parameters: JsonSchema.JsonSchema };
export type AgentToolResult = { readonly ok: true; readonly result: unknown } | { readonly ok: false; readonly error: string };

const Id = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/u)).annotate({ description: "Letters, digits, - and _; up to 64." });
const ShowCard = Schema.Struct({
  card_id: Id.annotate({ description: "Your name for this card. Showing the same id again replaces the card for everyone." }),
  title: Schema.String.annotate({ description: "A short heading, up to 120 characters." }),
  text: Schema.optionalKey(Schema.String.annotate({ description: "Body text, up to 2000 characters." })),
  list: Schema.optionalKey(Schema.Array(Schema.String).annotate({ description: "Bullet points, such as an agenda or a checklist." })),
  ask: Schema.optionalKey(
    Schema.Struct({
      kind: Schema.Literals(["choice", "text", "rating"]).annotate({ description: "choice for a question or poll, text for a short written answer, rating for a 1-to-scale score." }),
      label: Schema.String.annotate({ description: "The question." }),
      options: Schema.optionalKey(Schema.Array(Schema.String).annotate({ description: "For choice: 2 to 12 options." })),
      multiple: Schema.optionalKey(Schema.Boolean.annotate({ description: "For choice: allow picking several." })),
      scale: Schema.optionalKey(Schema.Number.annotate({ description: "For rating: 3 to 10, default 5." })),
    }),
  ),
  participant_ids: Schema.optionalKey(Schema.Array(Schema.String).annotate({ description: "Show the card only to these participants. Leave out to show it to everyone." })),
});
const CardRef = Schema.Struct({ card_id: Id });
const CloseCard = Schema.Struct({ card_id: Id, show_results: Schema.optionalKey(Schema.Boolean.annotate({ description: "Add the answer totals to the closed card for everyone to see. Default true." })) });
const PrivateMessage = Schema.Struct({ participant_id: Schema.String.annotate({ description: "From list_participants." }), text: Schema.String.annotate({ description: "Only this person sees it: not the host, the chat, exports or webhooks." }) });
const Empty = Schema.Struct({});

const SUBMIT = { id: "submit", label: "Send", style: "primary" } as const;
const ANSWER = "answer";

type Tool = { readonly description: string; readonly parameters: JsonSchema.JsonSchema; readonly run: (host: AgentToolsHost, args: unknown) => Promise<unknown> };
/** Ties a tool's argument schema to its runner, so the JSON Schema a model sees is the one its arguments are decoded with. */
const tool = <S extends Schema.Codec<unknown, unknown, never, never>>(definition: { readonly description: string; readonly input: S; readonly run: (host: AgentToolsHost, input: S["Type"]) => Promise<unknown> | unknown }): Tool => ({
  description: definition.description,
  parameters: Schema.toJsonSchemaDocument(definition.input).schema,
  run: async (host, args) => definition.run(host, Schema.decodeUnknownSync(definition.input)(args ?? {})),
});

const TOOLS = {
  list_participants: tool({
    description: "Who is in the call, with the participant_id to address a card or a private message to.",
    input: Empty,
    run: (host) =>
      host
        .participants()
        .filter((participant) => participant.participantId !== host.selfParticipantId())
        .map((participant) => ({ participant_id: participant.participantId, name: participant.displayName })),
  }),
  show_card: tool({
    description: "Shows a card in the call: information, a checklist, a question, a poll or a rating. Answers come back through card_answers.",
    input: ShowCard,
    run: (host, input) => host.sendCard(cardFromTool(input, nextRevision(host, input.card_id))),
  }),
  close_card: tool({
    description: "Closes a card so nobody can answer it any more, optionally showing the totals to everyone.",
    input: CloseCard,
    run: (host, input) => {
      const card = currentCard(host, input.card_id);
      const closed = closeCard(card, input.show_results === false ? [] : totals(card, currentAnswers(host, card)));
      return host.sendCard(closed);
    },
  }),
  card_answers: tool({
    description: "The answers to a card so far, by person, with totals for a choice question.",
    input: CardRef,
    run: (host, input) => {
      const card = currentCard(host, input.card_id);
      const names = new Map(host.participants().map((participant) => [participant.participantId, participant.displayName]));
      const answers = currentAnswers(host, card);
      return {
        state: card.state,
        answers: answers.map((response) => ({ participant_id: response.responderParticipantId, name: names.get(response.responderParticipantId) ?? null, answer: answerText(card, response) })),
        totals: totals(card, answers),
      };
    },
  }),
  send_private_message: tool({
    description: "Sends one person a message only they can see.",
    input: PrivateMessage,
    run: (host, input) => host.sendPrivate({ toParticipantId: input.participant_id, text: input.text }),
  }),
  private_messages: tool({
    description: "Private messages between you and each person, oldest first.",
    input: Empty,
    run: (host) => host.snapshot().privateMessages.map((message) => ({ from: message.fromParticipantId, to: message.toParticipantId, name: message.displayName, text: message.text, at: message.createdAt })),
  }),
} satisfies Record<string, Tool>;

export type AgentToolName = keyof typeof TOOLS;
const isToolName = (name: string): name is AgentToolName => Object.hasOwn(TOOLS, name);

export type AgentTools = {
  readonly definitions: readonly AgentToolDefinition[];
  /** Runs one tool call. Arguments are model output, so they are validated here and errors come back as results the model can read. */
  readonly call: (name: string, args: unknown) => Promise<AgentToolResult>;
};

export function agentTools(host: AgentToolsHost): AgentTools {
  const definitions = Object.entries(TOOLS).flatMap(([name, definition]) => (isToolName(name) ? [{ name, description: definition.description, parameters: definition.parameters }] : []));
  return {
    definitions,
    call: async (name, args) => {
      if (!isToolName(name)) return { ok: false, error: `Unknown tool ${name}` };
      try {
        const result = await TOOLS[name].run(host, args);
        return isRejected(result) ? { ok: false, error: rejection(result) } : { ok: true, result };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}

function isRejected(result: unknown): result is { readonly kind: "rejected" | "delivery_unknown" | "unavailable"; readonly reason?: string } {
  return typeof result === "object" && result !== null && "kind" in result && (result.kind === "rejected" || result.kind === "delivery_unknown" || result.kind === "unavailable");
}

function rejection(result: { readonly kind: string; readonly reason?: string }): string {
  if (result.kind === "rejected") return `Chalk rejected it: ${result.reason ?? "unknown"}`;
  return result.kind === "unavailable" ? "Not connected to the call yet" : "No answer from Chalk; try again";
}

function nextRevision(host: AgentToolsHost, cardId: string): number {
  return (host.snapshot().cards.find((card) => card.cardId === cardId)?.revision ?? 0) + 1;
}

function currentCard(host: AgentToolsHost, cardId: string): AgentCard {
  const card = host.snapshot().cards.find((candidate) => candidate.cardId === cardId);
  if (!card) throw new Error(`No card ${cardId}`);
  return card;
}

/** Each person's latest answer to the card, across its revisions: a revision that only adds totals keeps earlier answers. */
function currentAnswers(host: AgentToolsHost, card: AgentCard): readonly AgentCardResponse[] {
  const latest = new Map<string, AgentCardResponse>();
  for (const response of host.snapshot().responses) if (response.cardId === card.cardId) latest.set(response.responderParticipantId, response);
  return [...latest.values()];
}

function cardFromTool(input: (typeof ShowCard)["Type"], revision: number): AgentCardInput {
  const blocks: AgentCardBlock[] = [];
  if (input.text) blocks.push({ type: "text", text: input.text });
  if (input.list?.length) blocks.push({ type: "list", style: "bullet", items: input.list });
  const ask = input.ask ? askBlock(input.ask) : null;
  if (ask) blocks.push(ask);
  if (blocks.length === 0) blocks.push({ type: "text", text: input.title, tone: "heading" });
  return { cardId: input.card_id, revision, state: "open", audience: input.participant_ids?.length ? input.participant_ids : null, responders: null, title: input.title, blocks, actions: ask ? [SUBMIT] : [] };
}

function askBlock(ask: NonNullable<(typeof ShowCard)["Type"]["ask"]>): AgentCardBlock {
  switch (ask.kind) {
    case "choice":
      return { type: "choices", id: ANSWER, label: ask.label, options: (ask.options ?? []).map((label, index) => ({ id: `option-${index + 1}`, label })), multiple: ask.multiple === true, required: true };
    case "text":
      return { type: "short_text", id: ANSWER, label: ask.label, maxLength: 500, required: true };
    case "rating":
      return { type: "rating", id: ANSWER, label: ask.label, scale: ask.scale ?? 5, required: true };
  }
}

function closeCard(card: AgentCard, results: readonly string[]): AgentCardInput {
  const { senderParticipantId: _sender, createdAt: _created, updatedAt: _updated, ...input } = card;
  const blocks = results.length ? [...card.blocks, { type: "text", text: "Results", tone: "heading" } as const, { type: "list", style: "bullet", items: results } as const] : card.blocks;
  return { ...input, revision: card.revision + 1, state: "closed", blocks };
}

function choicesOf(card: AgentCard) {
  return card.blocks.find((block) => block.type === "choices");
}

function answerText(card: AgentCard, response: AgentCardResponse): string {
  const value = response.values[ANSWER];
  const labels = new Map(choicesOf(card)?.options.map((option) => [option.id, option.label]));
  if (Array.isArray(value)) return value.map((id) => labels.get(id) ?? id).join(", ");
  return String(value ?? "");
}

/** "Label: N" per option for a choice question; nothing for other cards. */
function totals(card: AgentCard, answers: readonly AgentCardResponse[]): readonly string[] {
  const choices = choicesOf(card);
  if (!choices) return [];
  return choices.options.map((option) => {
    const count = answers.filter((response) => {
      const value = response.values[ANSWER];
      return Array.isArray(value) && value.includes(option.id);
    }).length;
    return `${option.label}: ${count}`;
  });
}

/** Tools for a worker that joined with the full SpaceClient (for example `@q9labsai/chalk-client/node`). */
export function spaceClientAgentTools(client: SpaceClient): AgentTools {
  return agentTools({
    snapshot: () => client.getSnapshot().agents,
    participants: () => client.getSnapshot().participants.roster,
    selfParticipantId: () => client.getSnapshot().self.participantId,
    sendCard: (card) => client.agents.sendCard(card),
    sendPrivate: (input) => client.agents.sendPrivate(input),
  });
}

/** Tools for a worker that holds only a Sync connection: enough for cards and private messages, with no media. */
export function syncClientAgentTools(sync: V1SyncClient): AgentTools {
  return agentTools({
    snapshot: () => sync.agents.getSnapshot(),
    participants: () => sync.getSnapshot().control?.participants ?? [],
    selfParticipantId: () => sync.getSnapshot().participantId,
    sendCard: (card) => sync.agents.sendCard(card),
    sendPrivate: (input) => sync.agents.sendPrivate(input),
  });
}
