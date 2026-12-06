import type { AgentCardInputBlock, AgentCardRespondResult, AgentCardResponseValue, AgentCardResponseValues, AgentPrivateSendResult } from "./types";
import type { AgentCardView } from "./view";

type Sent = Promise<AgentCardRespondResult | AgentPrivateSendResult | { readonly kind: "unavailable" }>;

export type AgentCardsUiPorts = {
  readonly respond: (input: { readonly cardId: string; readonly revision: number; readonly actionId: string; readonly values: AgentCardResponseValues }) => Sent;
  readonly sendPrivate: (input: { readonly toParticipantId: string; readonly text: string }) => Sent;
};

/** One card revision's answer in progress. A new revision starts a fresh draft. */
export type AgentCardDraft = { readonly values: AgentCardResponseValues; readonly sending: boolean; readonly failed: boolean };
/** A private reply being typed to one Agent. */
export type AgentReplyDraft = { readonly text: string; readonly failed: boolean };

type State = { readonly dismissed: ReadonlySet<string>; readonly cards: ReadonlyMap<string, AgentCardDraft>; readonly replies: ReadonlyMap<string, AgentReplyDraft>; readonly now: number };

const idleCard: AgentCardDraft = { values: {}, sending: false, failed: false };
const idleReply: AgentReplyDraft = { text: "", failed: false };
const key = (view: AgentCardView) => `${view.card.cardId}:${view.card.revision}`;

/**
 * What a person does with Agent cards in their call UI: picks answers, sends them, dismisses closed cards, replies
 * privately and watches timers. Web and React Native keep one of these per call and only render its state.
 */
export class AgentCardsUi {
  readonly #ports: AgentCardsUiPorts;
  readonly #listeners = new Set<() => void>();
  #state: State = { dismissed: new Set(), cards: new Map(), replies: new Map(), now: Date.now() };

  constructor(ports: AgentCardsUiPorts) {
    this.#ports = ports;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };
  getSnapshot = (): State => this.#state;

  visible(cards: readonly AgentCardView[]): readonly AgentCardView[] {
    return cards.filter((view) => !this.#state.dismissed.has(key(view)));
  }

  draft(view: AgentCardView): AgentCardDraft {
    return this.#state.cards.get(key(view)) ?? idleCard;
  }

  /** Whether the person may still change this card's inputs. */
  editable(view: AgentCardView): boolean {
    return view.canAnswer && !this.draft(view).sending;
  }

  setValue(view: AgentCardView, blockId: string, value: AgentCardResponseValue): void {
    const draft = this.draft(view);
    this.#putCard(view, { ...draft, values: { ...draft.values, [blockId]: value } });
  }

  /** Picks an option: a single choice replaces the answer, a multiple choice toggles it. */
  choose(view: AgentCardView, block: Extract<AgentCardInputBlock, { readonly type: "choices" }>, optionId: string): void {
    const current = this.draft(view).values[block.id];
    const selected = Array.isArray(current) ? current : [];
    if (!block.multiple) return this.setValue(view, block.id, [optionId]);
    this.setValue(view, block.id, selected.includes(optionId) ? selected.filter((id) => id !== optionId) : [...selected, optionId]);
  }

  async submit(view: AgentCardView, actionId: string): Promise<void> {
    const draft = this.draft(view);
    this.#putCard(view, { ...draft, sending: true, failed: false });
    const accepted = await sent(this.#ports.respond({ cardId: view.card.cardId, revision: view.card.revision, actionId, values: draft.values }));
    this.#putCard(view, { ...this.draft(view), sending: false, failed: !accepted });
  }

  dismiss(view: AgentCardView): void {
    this.#set({ dismissed: new Set(this.#state.dismissed).add(key(view)) });
  }

  reply(agentParticipantId: string): AgentReplyDraft {
    return this.#state.replies.get(agentParticipantId) ?? idleReply;
  }

  setReply(agentParticipantId: string, text: string): void {
    this.#putReply(agentParticipantId, { ...this.reply(agentParticipantId), text });
  }

  async sendReply(agentParticipantId: string): Promise<void> {
    const text = this.reply(agentParticipantId).text.trim();
    if (!text) return;
    const accepted = await sent(this.#ports.sendPrivate({ toParticipantId: agentParticipantId, text }));
    this.#putReply(agentParticipantId, accepted ? idleReply : { ...this.reply(agentParticipantId), failed: true });
  }

  /** "Label m:ss" left on a timer block. */
  timerText(endsAt: string, label?: string): string {
    const seconds = Math.max(0, Math.ceil((Date.parse(endsAt) - this.#state.now) / 1000));
    return `${label ? `${label} ` : ""}${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  }

  /** Ticks the clock each second while some card shows a timer; returns the stop. */
  startClock(): () => void {
    const timer = setInterval(() => this.#set({ now: Date.now() }), 1000);
    return () => clearInterval(timer);
  }

  #putCard(view: AgentCardView, draft: AgentCardDraft): void {
    this.#set({ cards: new Map(this.#state.cards).set(key(view), draft) });
  }

  #putReply(agentParticipantId: string, draft: AgentReplyDraft): void {
    this.#set({ replies: new Map(this.#state.replies).set(agentParticipantId, draft) });
  }

  #set(patch: Partial<State>): void {
    this.#state = { ...this.#state, ...patch };
    for (const listener of this.#listeners) listener();
  }
}

/** Whether Sync accepted it; a lost or refused send is shown as "didn't send" either way. */
async function sent(result: Sent): Promise<boolean> {
  return (await result.catch(() => null))?.kind === "accepted";
}

/** Whether any of these cards shows a countdown, so the clock only ticks when something on screen moves. */
export function agentCardsHaveTimer(cards: readonly AgentCardView[]): boolean {
  return cards.some((view) => view.card.blocks.some((block) => block.type === "timer"));
}
