import { agentCardAnswerComplete, agentCardAnswerText, agentCardsHaveTimer, AgentCardsUi, type AgentCardBlock, type AgentCardView, type AgentConversationView } from "@q9labsai/chalk-client";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { useAgents, type UseAgentsResult } from "../hooks/space-hooks";
import type { Frame } from "../motion/MovingFrame";
import { AIBadge } from "../primitives/AIBadge";
import { ChalkText } from "../primitives/ChalkText";
import { PillButton } from "../primitives/PillButton";
import { TextField } from "../sheets/people-chat/TextField";
import { useTheme } from "../theme/theme";
import { corners, space } from "../theme/tokens";

const CARD_WIDTH = 320;
const GAP = space[2];

/**
 * Where the cards go so the stage shrinks around them instead of being covered: a column at the right of a wide stage,
 * or a band at the bottom of a tall one, as tall as the cards up to 45% of the stage.
 */
export function agentCardsLayout(stage: Frame, cardsHeight: number): { readonly stage: Frame; readonly cards: Frame } {
  if (stage.width >= 2 * CARD_WIDTH && stage.width > stage.height) {
    const cards = { x: stage.x + stage.width - CARD_WIDTH, y: stage.y, width: CARD_WIDTH, height: stage.height };
    return { stage: cardsHeight > 0 ? { ...stage, width: stage.width - CARD_WIDTH - GAP } : stage, cards };
  }
  const band = Math.min(cardsHeight, Math.round(stage.height * 0.45));
  return { stage: band > 0 ? { ...stage, height: stage.height - band - GAP } : stage, cards: { x: stage.x, y: stage.y + stage.height - band, width: stage.width, height: band } };
}

export type AgentCardsState = { readonly ui: AgentCardsUi; readonly visible: readonly AgentCardView[]; readonly conversations: readonly AgentConversationView[] };

/** The cards this person hasn't dismissed and their private conversations with Agents. */
export function useAgentCards(): AgentCardsState {
  return useAgentCardsState(useAgents());
}

export function useAgentCardsState({ cards, conversations, respond, sendPrivate }: UseAgentsResult): AgentCardsState {
  const ui = useMemo(() => new AgentCardsUi({ respond, sendPrivate }), [respond, sendPrivate]);
  useSyncExternalStore(ui.subscribe, ui.getSnapshot, ui.getSnapshot);
  const visible = ui.visible(cards);
  const ticking = agentCardsHaveTimer(visible);
  // ast-grep-ignore: chalk.forbid-sdk-use-effect-tsx -- [timer] Ticks a shown timer card's countdown once a second and stops the interval when no timer card is shown or the cards unmount.
  useEffect(() => (ticking ? ui.startClock() : undefined), [ui, ticking]);
  return { ui, visible, conversations };
}

const agentCardsEmpty = (state: AgentCardsState): boolean => state.visible.length === 0 && state.conversations.length === 0;

/** The height the cards take: the last one measured while they show, and none once they're gone. */
export const agentCardsHeight = (state: AgentCardsState, measured: number): number => (agentCardsEmpty(state) ? 0 : measured);

/** Cards and private messages from Agents, in the room `agentCardsLayout` leaves beside the stage. */
export function AgentCardsView({ frame, onContentHeight, ...state }: AgentCardsState & { readonly frame: Frame; readonly onContentHeight: (height: number) => void }): React.JSX.Element | null {
  const { ui, visible, conversations } = state;
  if (agentCardsEmpty(state)) return null;
  return (
    <ScrollView accessibilityLabel="From AI participants" contentContainerStyle={styles.stack} onContentSizeChange={(_width, height) => onContentHeight(height)} style={[styles.overlay, { top: frame.y, left: frame.x, width: frame.width, height: frame.height }]} testID="agent-cards">
      {conversations.map((conversation) => (
        <PrivateConversation conversation={conversation} key={conversation.agentParticipantId} ui={ui} />
      ))}
      {visible.map((view) => (
        <AgentCardPanel key={`${view.card.cardId}:${view.card.revision}`} ui={ui} view={view} />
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

function AgentCardPanel({ view, ui }: { readonly view: AgentCardView; readonly ui: AgentCardsUi }): React.JSX.Element {
  const { card } = view;
  const draft = ui.draft(view);
  return (
    <Panel label={`Card from ${view.agentName}${card.title ? `: ${card.title}` : ""}`} testID={`agent-card.${card.cardId}`}>
      <Sender name={view.agentName} note={card.state === "closed" ? "Closed" : view.onlyYou ? "Only you" : undefined} />
      {card.title ? <ChalkText variant="cardTitle">{card.title}</ChalkText> : null}
      {card.blocks.map((block, index) => (
        <Block block={block} key={"id" in block ? block.id : index} ui={ui} view={view} />
      ))}
      {view.answer ? (
        <ChalkText tone="textMuted" variant="meta">
          You answered: {agentCardAnswerText(card, view.answer) || card.actions.find((action) => action.id === view.answer?.actionId)?.label}
        </ChalkText>
      ) : null}
      {draft.failed ? (
        <ChalkText accessibilityRole="alert" tone="dangerText" variant="meta">
          Your answer didn't send. Try again.
        </ChalkText>
      ) : null}
      <View style={styles.actions}>
        {card.state === "closed" || !view.canAnswer ? <PillButton label="Dismiss" onPress={() => ui.dismiss(view)} size="sm" /> : null}
        {view.canAnswer
          ? card.actions.map((action) => (
              <PillButton disabled={draft.sending || !agentCardAnswerComplete(card, draft.values)} key={action.id} label={action.label} onPress={() => void ui.submit(view, action.id)} size="sm" variant={action.style === "primary" ? "primary" : action.style === "danger" ? "danger" : "secondary"} />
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

function Block({ block, view, ui }: { readonly block: AgentCardBlock; readonly view: AgentCardView; readonly ui: AgentCardsUi }): React.JSX.Element | null {
  const { colors } = useTheme();
  const values = ui.draft(view).values;
  const disabled = !ui.editable(view);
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
      return (
        <ChalkText tabular variant="body">
          {ui.timerText(block.endsAt, block.label)}
        </ChalkText>
      );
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
            return <Option disabled={disabled} key={option.id} label={option.label} onPress={() => ui.choose(view, block, option.id)} role={block.multiple ? "checkbox" : "radio"} selected={on} />;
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
            <TextField accessibilityLabel={block.label} editable={!disabled} maxLength={block.maxLength} onChangeText={(text) => ui.setValue(view, block.id, text)} placeholder={block.placeholder} value={typeof value === "string" ? value : ""} />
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
                <Option disabled={disabled} label={String(score)} onPress={() => ui.setValue(view, block.id, score)} role="radio" selected={value === score} />
              </View>
            ))}
          </View>
        </View>
      );
    }
  }
}

function PrivateConversation({ conversation, ui }: { readonly conversation: AgentConversationView; readonly ui: AgentCardsUi }): React.JSX.Element {
  const { colors } = useTheme();
  const agent = conversation.agentParticipantId;
  const reply = ui.reply(agent);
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
          <TextField accessibilityLabel={`Reply privately to ${conversation.agentName}`} onChangeText={(text) => ui.setReply(agent, text)} onSubmitEditing={() => void ui.sendReply(agent)} placeholder="Reply privately" returnKeyType="send" value={reply.text} />
        </View>
        <PillButton disabled={!reply.text.trim()} label="Send" onPress={() => void ui.sendReply(agent)} size="sm" variant="primary" />
      </View>
      {reply.failed ? (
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
