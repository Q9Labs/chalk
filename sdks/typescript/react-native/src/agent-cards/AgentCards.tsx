import { agentCardAnswerComplete, agentCardAnswerText, type AgentCardBlock, type AgentCardResponseValue, type AgentCardView, type AgentConversationView } from "@q9labsai/chalk-client";
import { useEffect, useState } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { useAgents, type UseAgentsResult } from "../hooks/space-hooks";
import type { Frame } from "../motion/MovingFrame";
import { AIBadge } from "../primitives/AIBadge";
import { ChalkText } from "../primitives/ChalkText";
import { PillButton } from "../primitives/PillButton";
import { TextField } from "../sheets/people-chat/TextField";
import { useTheme } from "../theme/theme";
import { corners, space } from "../theme/tokens";

type Values = Readonly<Record<string, AgentCardResponseValue>>;
type Sent = Promise<{ readonly kind: string }>;
const CARD_WIDTH = 352;

/** Cards and private messages from Agents, stacked over the stage's top-right corner, as on web. */
export function AgentCards({ frame }: { readonly frame: Frame }): React.JSX.Element | null {
  return <AgentCardsView frame={frame} {...useAgents()} />;
}

export function AgentCardsView({ frame, cards, conversations, respond, sendPrivate }: UseAgentsResult & { readonly frame: Frame }): React.JSX.Element | null {
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());
  const visible = cards.filter((view) => !dismissed.has(`${view.card.cardId}:${view.card.revision}`));
  if (visible.length === 0 && conversations.length === 0) return null;
  const width = Math.min(CARD_WIDTH, frame.width - 2 * space[2]);
  return (
    <ScrollView accessibilityLabel="From AI participants" contentContainerStyle={styles.stack} style={[styles.overlay, { top: frame.y + space[2], left: frame.x + frame.width - width - space[2], width, maxHeight: frame.height - space[4] }]} testID="agent-cards">
      {conversations.map((conversation) => (
        <PrivateConversation conversation={conversation} key={conversation.agentParticipantId} onSend={(text) => sendPrivate({ toParticipantId: conversation.agentParticipantId, text })} />
      ))}
      {visible.map((view) => (
        <AgentCardPanel
          key={`${view.card.cardId}:${view.card.revision}`}
          onDismiss={() => setDismissed((current) => new Set(current).add(`${view.card.cardId}:${view.card.revision}`))}
          onRespond={(actionId, values) => respond({ cardId: view.card.cardId, revision: view.card.revision, actionId, values })}
          view={view}
        />
      ))}
    </ScrollView>
  );
}

function Panel({ label, testID, children }: { readonly label: string; readonly testID: string; readonly children: React.ReactNode }): React.JSX.Element {
  const { colors } = useTheme();
  return (
    <View accessibilityLabel={label} style={[styles.panel, { backgroundColor: colors.surface, borderColor: colors.line }]} testID={testID}>
      {children}
    </View>
  );
}

function Sender({ name, note }: { readonly name: string; readonly note?: string }): React.JSX.Element {
  return (
    <View style={styles.sender}>
      <ChalkText numberOfLines={1} tone="textMuted" variant="label">
        {name}
      </ChalkText>
      <AIBadge />
      {note ? (
        <ChalkText style={styles.note} tone="textMuted" variant="label">
          {note}
        </ChalkText>
      ) : null}
    </View>
  );
}

function AgentCardPanel({ view, onRespond, onDismiss }: { readonly view: AgentCardView; readonly onRespond: (actionId: string, values: Values) => Sent; readonly onDismiss: () => void }): React.JSX.Element {
  const { card } = view;
  const [values, setValues] = useState<Values>({});
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState(false);
  const send = async (actionId: string) => {
    setSending(true);
    const result = await onRespond(actionId, values).catch(() => ({ kind: "failed" }));
    setSending(false);
    setFailed(result.kind !== "accepted");
  };
  return (
    <Panel label={`Card from ${view.agentName}${card.title ? `: ${card.title}` : ""}`} testID={`agent-card.${card.cardId}`}>
      <Sender name={view.agentName} note={card.state === "closed" ? "Closed" : view.onlyYou ? "Only you" : undefined} />
      {card.title ? <ChalkText variant="cardTitle">{card.title}</ChalkText> : null}
      {card.blocks.map((block, index) => (
        <Block block={block} disabled={!view.canAnswer || sending} key={"id" in block ? block.id : index} onChange={(id, value) => setValues((current) => ({ ...current, [id]: value }))} values={values} />
      ))}
      {view.answer ? (
        <ChalkText tone="textMuted" variant="meta">
          You answered: {agentCardAnswerText(card, view.answer) || card.actions.find((action) => action.id === view.answer?.actionId)?.label}
        </ChalkText>
      ) : null}
      {failed ? (
        <ChalkText accessibilityRole="alert" tone="dangerText" variant="meta">
          Your answer didn't send. Try again.
        </ChalkText>
      ) : null}
      <View style={styles.actions}>
        {card.state === "closed" || !view.canAnswer ? <PillButton label="Dismiss" onPress={onDismiss} size="sm" /> : null}
        {view.canAnswer
          ? card.actions.map((action) => (
              <PillButton disabled={sending || !agentCardAnswerComplete(card, values)} key={action.id} label={action.label} onPress={() => void send(action.id)} size="sm" variant={action.style === "primary" ? "primary" : action.style === "danger" ? "danger" : "secondary"} />
            ))
          : null}
      </View>
    </Panel>
  );
}

function Option({ label, selected, disabled, role, onPress }: { readonly label: string; readonly selected: boolean; readonly disabled: boolean; readonly role: "radio" | "checkbox"; readonly onPress: () => void }): React.JSX.Element {
  const { colors } = useTheme();
  return (
    <Pressable accessibilityLabel={label} accessibilityRole={role} accessibilityState={{ checked: selected, disabled }} disabled={disabled} onPress={onPress} style={[styles.option, { borderColor: selected ? colors.focus : colors.line, backgroundColor: selected ? colors.hover : colors.raised }]}>
      <ChalkText variant="body">{label}</ChalkText>
    </Pressable>
  );
}

function Block({ block, values, disabled, onChange }: { readonly block: AgentCardBlock; readonly values: Values; readonly disabled: boolean; readonly onChange: (id: string, value: AgentCardResponseValue) => void }): React.JSX.Element | null {
  const { colors } = useTheme();
  switch (block.type) {
    case "text":
      return (
        <ChalkText tone={block.tone === "muted" ? "textMuted" : "text"} variant={block.tone === "heading" ? "bodyStrong" : "body"}>
          {block.text}
        </ChalkText>
      );
    case "list":
      return (
        <View style={styles.list}>
          {block.items.map((item, index) => (
            <ChalkText key={index} variant="body">
              {block.style === "number" ? `${index + 1}.` : "•"} {item}
            </ChalkText>
          ))}
        </View>
      );
    case "code":
      return (
        <View style={[styles.code, { backgroundColor: colors.raised }]}>
          <ChalkText variant="meta">{block.code}</ChalkText>
        </View>
      );
    case "timer":
      return <Countdown endsAt={block.endsAt} label={block.label} />;
    case "image":
      return <ChalkText variant="meta">{block.alt}</ChalkText>;
    case "choices": {
      const chosen = values[block.id];
      const selected = Array.isArray(chosen) ? chosen : [];
      return (
        <View accessibilityRole={block.multiple ? undefined : "radiogroup"} style={styles.list}>
          {block.label ? <ChalkText variant="body">{block.label}</ChalkText> : null}
          {block.options.map((option) => {
            const on = selected.includes(option.id);
            return <Option disabled={disabled} key={option.id} label={option.label} onPress={() => onChange(block.id, block.multiple ? (on ? selected.filter((id) => id !== option.id) : [...selected, option.id]) : [option.id])} role={block.multiple ? "checkbox" : "radio"} selected={on} />;
          })}
        </View>
      );
    }
    case "short_text": {
      const value = values[block.id];
      return (
        <View style={styles.list}>
          <ChalkText variant="body">{block.label}</ChalkText>
          <View style={[styles.field, { backgroundColor: colors.raised, borderColor: colors.line }]}>
            <TextField accessibilityLabel={block.label} editable={!disabled} maxLength={block.maxLength} onChangeText={(text) => onChange(block.id, text)} placeholder={block.placeholder} value={typeof value === "string" ? value : ""} />
          </View>
        </View>
      );
    }
    case "rating": {
      const value = values[block.id];
      return (
        <View accessibilityLabel={block.label} accessibilityRole="radiogroup" style={styles.list}>
          <ChalkText variant="body">{block.label}</ChalkText>
          <View style={styles.scale}>
            {Array.from({ length: block.scale }, (_, index) => index + 1).map((score) => (
              <View key={score} style={styles.score}>
                <Option disabled={disabled} label={String(score)} onPress={() => onChange(block.id, score)} role="radio" selected={value === score} />
              </View>
            ))}
          </View>
        </View>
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
    <ChalkText tabular variant="body">
      {label ? `${label} ` : ""}
      {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
    </ChalkText>
  );
}

function PrivateConversation({ conversation, onSend }: { readonly conversation: AgentConversationView; readonly onSend: (text: string) => Sent }): React.JSX.Element {
  const { colors } = useTheme();
  const [draft, setDraft] = useState("");
  const [failed, setFailed] = useState(false);
  const send = async () => {
    const text = draft.trim();
    if (!text) return;
    const result = await onSend(text).catch(() => ({ kind: "failed" }));
    setFailed(result.kind !== "accepted");
    if (result.kind === "accepted") setDraft("");
  };
  return (
    <Panel label={`Private messages with ${conversation.agentName}`} testID={`agent-private.${conversation.agentParticipantId}`}>
      <Sender name={conversation.agentName} note="Only you can see this" />
      {conversation.messages.map((message) => {
        const fromAgent = message.fromParticipantId === conversation.agentParticipantId;
        return (
          <View key={message.messageId} style={[styles.bubble, fromAgent ? styles.theirs : styles.mine, { backgroundColor: fromAgent ? colors.raised : colors.hover }]}>
            <ChalkText variant="body">{message.text}</ChalkText>
          </View>
        );
      })}
      <View style={styles.reply}>
        <View style={[styles.field, styles.grow, { backgroundColor: colors.raised, borderColor: colors.line }]}>
          <TextField accessibilityLabel={`Reply privately to ${conversation.agentName}`} onChangeText={setDraft} onSubmitEditing={() => void send()} placeholder="Reply privately" returnKeyType="send" value={draft} />
        </View>
        <PillButton disabled={!draft.trim()} label="Send" onPress={() => void send()} size="sm" variant="primary" />
      </View>
      {failed ? (
        <ChalkText accessibilityRole="alert" tone="dangerText" variant="meta">
          That didn't send. Try again.
        </ChalkText>
      ) : null}
    </Panel>
  );
}

const styles = StyleSheet.create({
  overlay: { position: "absolute" },
  stack: { gap: space[2] },
  panel: { gap: space[2], padding: space[3], borderRadius: corners.xl, borderWidth: StyleSheet.hairlineWidth },
  sender: { flexDirection: "row", alignItems: "center", gap: space[1] },
  note: { marginLeft: "auto" },
  list: { gap: space["1-5"] },
  code: { padding: space[2], borderRadius: corners.md },
  option: { paddingHorizontal: space[3], paddingVertical: space[2], borderRadius: corners.md, borderWidth: 1 },
  scale: { flexDirection: "row", gap: space[1] },
  score: { flex: 1 },
  field: { height: 40, paddingHorizontal: space[3], borderRadius: corners.md, borderWidth: StyleSheet.hairlineWidth, justifyContent: "center" },
  grow: { flex: 1 },
  actions: { flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: space[2] },
  bubble: { maxWidth: "85%", paddingHorizontal: space["2-5"], paddingVertical: space["1-5"], borderRadius: corners.lg },
  theirs: { alignSelf: "flex-start" },
  mine: { alignSelf: "flex-end" },
  reply: { flexDirection: "row", alignItems: "center", gap: space[2] },
});
