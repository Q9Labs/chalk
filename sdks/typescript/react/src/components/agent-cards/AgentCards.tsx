import { agentCardAnswerComplete, agentCardAnswerText, agentCardsHaveTimer, AgentCardsUi, type AgentCardBlock, type AgentCardView, type AgentConversationView } from "@q9labsai/chalk-client";
import React, { useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useAgents } from "../../bindings/agents";
import { cn } from "../../utils/cn";
import { AIBadge } from "../atomic/AIBadge";
import { ChalkButton } from "../chalk-ui/ChalkButton";
import { ChalkInput } from "../chalk-ui/ChalkInput";
import { ChalkPanel } from "../chalk-ui/ChalkPanel";

/** Cards and private messages from Agents in the call, in their own column (wide) or band above the dock (narrow), so the Stage shrinks around them instead of being covered. */
export function AgentCards(): React.JSX.Element | null {
  const { cards, conversations, respond, sendPrivate } = useAgents();
  const ui = useMemo(() => new AgentCardsUi({ respond, sendPrivate }), [respond, sendPrivate]);
  useSyncExternalStore(ui.subscribe, ui.getSnapshot, ui.getSnapshot);
  const visible = ui.visible(cards);
  const ticking = agentCardsHaveTimer(visible);
  // ast-grep-ignore: chalk.forbid-sdk-use-effect-tsx -- [timer] Ticks a shown timer card's countdown once a second and stops the interval when no timer card is shown or the cards unmount.
  useEffect(() => (ticking ? ui.startClock() : undefined), [ui, ticking]);
  const ref = useBlockSize<HTMLElement>("--chalk-agent-cards-height");
  if (visible.length === 0 && conversations.length === 0) return null;
  return (
    <section ref={ref} aria-label="From AI participants" className="chalk-agent-cards">
      {conversations.map((conversation) => (
        <PrivateConversation key={conversation.agentParticipantId} conversation={conversation} ui={ui} />
      ))}
      {visible.map((view) => (
        <AgentCardPanel key={`${view.card.cardId}:${view.card.revision}`} view={view} ui={ui} />
      ))}
    </section>
  );
}

/** Publishes the element's height on the call frame, so the Stage can end above a band of cards. */
function useBlockSize<T extends HTMLElement>(property: string) {
  const [element, setElement] = useState<T | null>(null);
  useLayoutEffect(() => {
    const frame = element?.closest<HTMLElement>(".chalk-frame");
    if (!element || !frame) return;
    const observer = new ResizeObserver(() => frame.style.setProperty(property, `${element.offsetHeight}px`));
    observer.observe(element);
    return () => {
      observer.disconnect();
      frame.style.removeProperty(property);
    };
  }, [element, property]);
  return setElement;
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

function AgentCardPanel({ view, ui }: { readonly view: AgentCardView; readonly ui: AgentCardsUi }): React.JSX.Element {
  const { card } = view;
  const draft = ui.draft(view);
  return (
    <ChalkPanel role="article" aria-label={`Card from ${view.agentName}${card.title ? `: ${card.title}` : ""}`} data-agent-card={card.cardId} data-card-state={card.state} className="p-3" contentClassName="flex flex-col gap-2">
      <Sender name={view.agentName} note={card.state === "closed" ? "Closed" : view.onlyYou ? "Only you" : undefined} />
      {card.title ? <h3 className="text-sm font-semibold">{card.title}</h3> : null}
      {card.blocks.map((block, index) => (
        <Block key={"id" in block ? block.id : index} block={block} view={view} ui={ui} />
      ))}
      {view.answer ? <p className="text-xs text-[var(--chalk-app-text-muted,var(--chalk-muted-text))]">You answered: {agentCardAnswerText(card, view.answer) || card.actions.find((action) => action.id === view.answer?.actionId)?.label}</p> : null}
      {draft.failed ? (
        <p role="alert" className="text-xs text-[var(--chalk-app-danger,var(--chalk-danger))]">
          Your answer didn't send. Try again.
        </p>
      ) : null}
      <div className="flex flex-wrap justify-end gap-2">
        {card.state === "closed" || !view.canAnswer ? (
          <ChalkButton variant="ghost" onClick={() => ui.dismiss(view)}>
            Dismiss
          </ChalkButton>
        ) : null}
        {view.canAnswer
          ? card.actions.map((action) => (
              <ChalkButton
                key={action.id}
                variant={action.style === "primary" ? "solid" : "outline"}
                tone={action.style === "danger" ? "danger" : action.style === "primary" ? "accent" : "neutral"}
                disabled={!agentCardAnswerComplete(card, draft.values)}
                loading={draft.sending}
                onClick={() => void ui.submit(view, action.id)}
              >
                {action.label}
              </ChalkButton>
            ))
          : null}
      </div>
    </ChalkPanel>
  );
}

function Block({ block, view, ui }: { readonly block: AgentCardBlock; readonly view: AgentCardView; readonly ui: AgentCardsUi }): React.JSX.Element | null {
  const values = ui.draft(view).values;
  const disabled = !ui.editable(view);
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
      return (
        <p className="text-sm tabular-nums" role="timer">
          {ui.timerText(block.endsAt, block.label)}
        </p>
      );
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
                onClick={() => ui.choose(view, block, option.id)}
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
          <ChalkInput value={typeof value === "string" ? value : ""} maxLength={block.maxLength} placeholder={block.placeholder} disabled={disabled} onChange={(event) => ui.setValue(view, block.id, event.target.value)} />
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
                onClick={() => ui.setValue(view, block.id, score)}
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

function PrivateConversation({ conversation, ui }: { readonly conversation: AgentConversationView; readonly ui: AgentCardsUi }): React.JSX.Element {
  const agent = conversation.agentParticipantId;
  const reply = ui.reply(agent);
  return (
    <ChalkPanel role="article" aria-label={`Private messages with ${conversation.agentName}`} data-agent-private={conversation.agentParticipantId} className="p-3" contentClassName="flex flex-col gap-2">
      <Sender name={conversation.agentName} note="Only you can see this" />
      <ol className="flex max-h-48 flex-col gap-1.5 overflow-y-auto text-sm">
        {conversation.messages.map((message) => (
          <li
            key={message.messageId}
            className={cn(
              "max-w-[85%] whitespace-pre-wrap rounded-lg px-2.5 py-1.5",
              message.fromParticipantId === conversation.agentParticipantId ? "self-start bg-[var(--chalk-app-control,var(--chalk-surface))]" : "self-end bg-[var(--chalk-app-control-active,var(--chalk-surface))] text-[var(--chalk-app-control-active-text,inherit)]",
            )}
          >
            {message.text}
          </li>
        ))}
      </ol>
      <form
        className="flex gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void ui.sendReply(agent);
        }}
      >
        <ChalkInput wrapperClassName="flex-1" aria-label={`Reply privately to ${conversation.agentName}`} placeholder="Reply privately" value={reply.text} onChange={(event) => ui.setReply(agent, event.target.value)} />
        <ChalkButton type="submit" variant="solid" tone="accent" disabled={!reply.text.trim()}>
          Send
        </ChalkButton>
      </form>
      {reply.failed ? (
        <p role="alert" className="text-xs text-[var(--chalk-app-danger,var(--chalk-danger))]">
          That didn't send. Try again.
        </p>
      ) : null}
    </ChalkPanel>
  );
}
