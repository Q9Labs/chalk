import { agentCardAnswerComplete, agentCardAnswerText, type AgentCardBlock, type AgentCardResponseValue, type AgentCardView, type AgentConversationView } from "@q9labsai/chalk-client";
import React, { useEffect, useState } from "react";
import { useAgents } from "../../bindings/hooks";
import { cn } from "../../utils/cn";
import { AIBadge } from "../atomic/AIBadge";
import { ChalkButton } from "../chalk-ui/ChalkButton";
import { ChalkInput } from "../chalk-ui/ChalkInput";
import { ChalkPanel } from "../chalk-ui/ChalkPanel";

type Values = Readonly<Record<string, AgentCardResponseValue>>;

/** Cards and private messages from Agents in the call, stacked over the Stage's top-right corner. */
export function AgentCards(): React.JSX.Element | null {
  const { cards, conversations, respond, sendPrivate } = useAgents();
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());
  const visible = cards.filter((view) => !dismissed.has(`${view.card.cardId}:${view.card.revision}`));
  if (visible.length === 0 && conversations.length === 0) return null;
  return (
    <section aria-label="From AI participants" className="pointer-events-auto absolute right-3 top-3 z-40 flex max-h-[calc(100%-7rem)] w-[min(22rem,calc(100%-1.5rem))] flex-col gap-2 overflow-y-auto">
      {conversations.map((conversation) => (
        <PrivateConversation key={conversation.agentParticipantId} conversation={conversation} onSend={(text) => sendPrivate({ toParticipantId: conversation.agentParticipantId, text })} />
      ))}
      {visible.map((view) => (
        <AgentCardPanel
          key={`${view.card.cardId}:${view.card.revision}`}
          view={view}
          onRespond={(actionId, values) => respond({ cardId: view.card.cardId, revision: view.card.revision, actionId, values })}
          onDismiss={() => setDismissed((current) => new Set(current).add(`${view.card.cardId}:${view.card.revision}`))}
        />
      ))}
    </section>
  );
}

function Sender({ name, note }: { readonly name: string; readonly note?: string }): React.JSX.Element {
  return (
    <div className="flex items-center gap-1 text-xs text-[var(--chalk-app-text-muted,var(--chalk-muted-text))]">
      <span className="truncate font-medium">{name}</span>
      <AIBadge />
      {note ? <span className="ml-auto shrink-0">{note}</span> : null}
    </div>
  );
}

function AgentCardPanel({ view, onRespond, onDismiss }: { readonly view: AgentCardView; readonly onRespond: (actionId: string, values: Values) => Promise<{ readonly kind: string }>; readonly onDismiss: () => void }): React.JSX.Element {
  const { card } = view;
  const [values, setValues] = useState<Values>({});
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState(false);
  const complete = agentCardAnswerComplete(card, values);
  const send = async (actionId: string) => {
    setSending(true);
    setFailed(false);
    const result = await onRespond(actionId, values).catch(() => ({ kind: "failed" }));
    setSending(false);
    setFailed(result.kind !== "accepted");
  };
  return (
    <ChalkPanel role="article" aria-label={`Card from ${view.agentName}${card.title ? `: ${card.title}` : ""}`} data-agent-card={card.cardId} data-card-state={card.state} className="p-3" contentClassName="flex flex-col gap-2">
      <Sender name={view.agentName} note={card.state === "closed" ? "Closed" : view.onlyYou ? "Only you" : undefined} />
      {card.title ? <h3 className="text-sm font-semibold">{card.title}</h3> : null}
      {card.blocks.map((block, index) => (
        <Block key={"id" in block ? block.id : index} block={block} values={values} disabled={!view.canAnswer || sending} onChange={(id, value) => setValues((current) => ({ ...current, [id]: value }))} />
      ))}
      {view.answer ? <p className="text-xs text-[var(--chalk-app-text-muted,var(--chalk-muted-text))]">You answered: {agentCardAnswerText(card, view.answer) || card.actions.find((action) => action.id === view.answer?.actionId)?.label}</p> : null}
      {failed ? (
        <p role="alert" className="text-xs text-[var(--chalk-app-danger,var(--chalk-danger))]">
          Your answer didn't send. Try again.
        </p>
      ) : null}
      <div className="flex flex-wrap justify-end gap-2">
        {card.state === "closed" || !view.canAnswer ? (
          <ChalkButton variant="ghost" onClick={onDismiss}>
            Dismiss
          </ChalkButton>
        ) : null}
        {view.canAnswer
          ? card.actions.map((action) => (
              <ChalkButton key={action.id} variant={action.style === "primary" ? "solid" : "outline"} tone={action.style === "danger" ? "danger" : action.style === "primary" ? "accent" : "neutral"} disabled={!complete} loading={sending} onClick={() => void send(action.id)}>
                {action.label}
              </ChalkButton>
            ))
          : null}
      </div>
    </ChalkPanel>
  );
}

function Block({ block, values, disabled, onChange }: { readonly block: AgentCardBlock; readonly values: Values; readonly disabled: boolean; readonly onChange: (id: string, value: AgentCardResponseValue) => void }): React.JSX.Element | null {
  switch (block.type) {
    case "text":
      return <p className={cn("whitespace-pre-wrap text-sm", block.tone === "heading" && "font-semibold", block.tone === "muted" && "text-[var(--chalk-app-text-muted,var(--chalk-muted-text))]")}>{block.text}</p>;
    case "list": {
      const List = block.style === "number" ? "ol" : "ul";
      return (
        <List className={cn("flex flex-col gap-0.5 pl-5 text-sm", block.style === "number" ? "list-decimal" : "list-disc")}>
          {block.items.map((item, index) => (
            <li key={index}>{item}</li>
          ))}
        </List>
      );
    }
    case "code":
      return (
        <pre className="overflow-x-auto rounded-md bg-[var(--chalk-app-control,var(--chalk-surface))] p-2 text-xs">
          <code>{block.code}</code>
        </pre>
      );
    case "timer":
      return <Countdown endsAt={block.endsAt} label={block.label} />;
    case "image":
      return <p className="text-sm italic">{block.alt}</p>;
    case "choices": {
      const chosen = values[block.id];
      const selected = Array.isArray(chosen) ? chosen : [];
      return (
        <fieldset className="flex flex-col gap-1.5" disabled={disabled}>
          {block.label ? <legend className="mb-1 text-sm">{block.label}</legend> : null}
          {block.options.map((option) => {
            const on = selected.includes(option.id);
            return (
              <button
                key={option.id}
                type="button"
                role={block.multiple ? "checkbox" : "radio"}
                aria-checked={on}
                className={cn(
                  "rounded-md border px-3 py-2 text-left text-sm transition-colors disabled:opacity-60",
                  on
                    ? "border-[var(--chalk-app-control-active-line,var(--chalk-focus))] bg-[var(--chalk-app-control-active,var(--chalk-surface))] text-[var(--chalk-app-control-active-text,inherit)]"
                    : "border-[var(--chalk-app-line,var(--chalk-line))] bg-[var(--chalk-app-control,var(--chalk-surface))]",
                )}
                onClick={() => onChange(block.id, block.multiple ? (on ? selected.filter((id) => id !== option.id) : [...selected, option.id]) : [option.id])}
              >
                {option.label}
              </button>
            );
          })}
        </fieldset>
      );
    }
    case "short_text": {
      const value = values[block.id];
      return (
        <label className="flex flex-col gap-1 text-sm">
          {block.label}
          <ChalkInput value={typeof value === "string" ? value : ""} maxLength={block.maxLength} placeholder={block.placeholder} disabled={disabled} onChange={(event) => onChange(block.id, event.target.value)} />
        </label>
      );
    }
    case "rating": {
      const value = values[block.id];
      return (
        <fieldset className="flex flex-col gap-1" disabled={disabled}>
          <legend className="mb-1 text-sm">{block.label}</legend>
          <div className="flex gap-1" role="radiogroup" aria-label={block.label}>
            {Array.from({ length: block.scale }, (_, index) => index + 1).map((score) => (
              <button
                key={score}
                type="button"
                role="radio"
                aria-checked={value === score}
                className={cn(
                  "min-w-8 flex-1 rounded-md border py-1.5 text-sm disabled:opacity-60",
                  value === score ? "border-[var(--chalk-app-control-active-line,var(--chalk-focus))] bg-[var(--chalk-app-control-active,var(--chalk-surface))] text-[var(--chalk-app-control-active-text,inherit)]" : "border-[var(--chalk-app-line,var(--chalk-line))]",
                )}
                onClick={() => onChange(block.id, score)}
              >
                {score}
              </button>
            ))}
          </div>
          {block.lowLabel || block.highLabel ? (
            <div className="flex justify-between text-xs text-[var(--chalk-app-text-muted,var(--chalk-muted-text))]">
              <span>{block.lowLabel}</span>
              <span>{block.highLabel}</span>
            </div>
          ) : null}
        </fieldset>
      );
    }
  }
}

function Countdown({ endsAt, label }: { readonly endsAt: string; readonly label?: string }): React.JSX.Element {
  const end = Date.parse(endsAt);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.ceil((end - now) / 1000));
  return (
    <p className="text-sm tabular-nums" role="timer">
      {label ? `${label} ` : ""}
      {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
    </p>
  );
}

function PrivateConversation({ conversation, onSend }: { readonly conversation: AgentConversationView; readonly onSend: (text: string) => Promise<{ readonly kind: string }> }): React.JSX.Element {
  const [draft, setDraft] = useState("");
  const [failed, setFailed] = useState(false);
  const send = async (event: React.FormEvent) => {
    event.preventDefault();
    const text = draft.trim();
    if (!text) return;
    const result = await onSend(text).catch(() => ({ kind: "failed" }));
    setFailed(result.kind !== "accepted");
    if (result.kind === "accepted") setDraft("");
  };
  return (
    <ChalkPanel role="article" aria-label={`Private messages with ${conversation.agentName}`} data-agent-private={conversation.agentParticipantId} className="p-3" contentClassName="flex flex-col gap-2">
      <Sender name={conversation.agentName} note="Only you can see this" />
      <ol className="flex max-h-48 flex-col gap-1.5 overflow-y-auto text-sm">
        {conversation.messages.map((message) => (
          <li
            key={message.messageId}
            className={cn("max-w-[85%] whitespace-pre-wrap rounded-lg px-2.5 py-1.5", message.fromParticipantId === conversation.agentParticipantId ? "self-start bg-[var(--chalk-app-control,var(--chalk-surface))]" : "self-end bg-[var(--chalk-app-control-active,var(--chalk-surface))]")}
          >
            {message.text}
          </li>
        ))}
      </ol>
      <form className="flex gap-2" onSubmit={(event) => void send(event)}>
        <ChalkInput wrapperClassName="flex-1" aria-label={`Reply privately to ${conversation.agentName}`} placeholder="Reply privately" value={draft} onChange={(event) => setDraft(event.target.value)} />
        <ChalkButton type="submit" variant="solid" tone="accent" disabled={!draft.trim()}>
          Send
        </ChalkButton>
      </form>
      {failed ? (
        <p role="alert" className="text-xs text-[var(--chalk-app-danger,var(--chalk-danger))]">
          That didn't send. Try again.
        </p>
      ) : null}
    </ChalkPanel>
  );
}
