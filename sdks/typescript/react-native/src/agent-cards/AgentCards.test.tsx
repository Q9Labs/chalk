import type { AgentCard, AgentCardView, AgentConversationView } from "@q9labsai/chalk-client";
import type { ReactNode } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, vi } from "vitest";
import { AgentCardsView, agentCardsLayout, useAgentCardsState } from "./AgentCards";

type HostProps = { readonly children?: ReactNode | ((state: { readonly pressed: boolean }) => ReactNode); readonly [key: string]: unknown };

vi.mock("react-native", async () => {
  const { createElement } = await import("react");
  const host = (tag: string) => {
    function Host(props: HostProps) {
      const { children, ...rest } = props;
      return createElement(tag, rest, children instanceof Function ? children({ pressed: false }) : children);
    }
    return Host;
  };
  return {
    Platform: { OS: "ios", select: (choices: { readonly ios?: unknown }) => choices.ios },
    Pressable: host("Pressable"),
    ScrollView: host("ScrollView"),
    StyleSheet: { create: <Styles,>(styles: Styles) => styles, absoluteFill: {}, hairlineWidth: 1 },
    Text: host("Text"),
    TextInput: host("TextInput"),
    View: host("View"),
    findNodeHandle: () => null,
  };
});

vi.mock("react-native-reanimated", () => ({
  default: { View: "AnimatedView" },
  Easing: { bezier: () => () => 0, out: (easing: unknown) => easing, cubic: () => 0 },
  ReduceMotion: { System: "system" },
  useAnimatedStyle: () => ({}),
  useReducedMotion: () => false,
  useSharedValue: (value: unknown) => ({ value }),
  withTiming: (value: unknown) => value,
}));

vi.mock("react-native-svg", () => ({ default: "Svg", Path: "Path" }));

const AGENT = "018f2f65-2a77-7a44-8e9a-5b0b6f8d4c21";
const poll: AgentCard = {
  cardId: "lunch",
  revision: 1,
  state: "open",
  audience: null,
  responders: null,
  title: "Lunch",
  blocks: [
    {
      type: "choices",
      id: "answer",
      label: "Where?",
      options: [
        { id: "option-1", label: "Pizza" },
        { id: "option-2", label: "Sushi" },
      ],
      multiple: false,
      required: true,
    },
  ],
  actions: [{ id: "submit", label: "Send", style: "primary" }],
  senderParticipantId: AGENT,
  createdAt: "2026-12-06T10:00:00.000Z",
  updatedAt: "2026-12-06T10:00:00.000Z",
};
const frame = { x: 0, y: 0, width: 390, height: 600 };

function Cards(agents: Parameters<typeof useAgentCardsState>[0]) {
  return <AgentCardsView frame={frame} onContentHeight={() => undefined} {...useAgentCardsState(agents)} />;
}

function render(cards: readonly AgentCardView[], conversations: readonly AgentConversationView[] = []) {
  const responses: unknown[] = [];
  const respond = async (input: unknown) => {
    responses.push(input);
    return { kind: "accepted" as const };
  };
  const sendPrivate = vi.fn(async () => ({ kind: "unavailable" as const }));
  let renderer: ReactTestRenderer | undefined;
  act(() => {
    renderer = create(<Cards cards={cards} conversations={conversations} respond={respond} sendPrivate={sendPrivate} />);
  });
  if (!renderer) throw new Error("AgentCardsView did not render");
  return { renderer, responses };
}

/** The pressable a person would tap: the one labelled, or showing, this text. */
const byLabel = (renderer: ReactTestRenderer, label: string) => {
  const target = renderer.root.findAll((node) => typeof node.props.onPress === "function").find((node) => node.props.accessibilityLabel === label || node.findAll((child) => child.children.includes(label)).length > 0);
  if (!target) throw new Error(`Nothing to press for ${label}`);
  return target;
};

it("renders nothing without cards or private messages", () => {
  expect(render([]).renderer.toJSON()).toBeNull();
});

it("sends the chosen option for the card's current revision", async () => {
  const { renderer, responses } = render([{ card: poll, agentName: "Notes agent", onlyYou: false, answer: null, canAnswer: true }]);
  expect(renderer.root.findAllByProps({ accessibilityLabel: "Card from Notes agent: Lunch" })).not.toHaveLength(0);
  await act(async () => byLabel(renderer, "Sushi").props.onPress());
  await act(async () => byLabel(renderer, "Send").props.onPress());
  expect(responses).toEqual([{ cardId: "lunch", revision: 1, actionId: "submit", values: { answer: ["option-2"] } }]);
});

it("shows a closed card's answer and a private conversation only the recipient renders", () => {
  const answer = { cardId: "lunch", revision: 1, responderParticipantId: "me", actionId: "submit", values: { answer: ["option-1"] }, createdAt: "2026-12-06T10:00:01.000Z" };
  const conversation = { agentParticipantId: AGENT, agentName: "Notes agent", messages: [{ messageId: "m1", clientMessageId: "c1", fromParticipantId: AGENT, toParticipantId: "me", displayName: "Notes agent", text: "Your seat code is 7731", createdAt: "2026-12-06T10:00:02.000Z" }] };
  const { renderer } = render([{ card: { ...poll, state: "closed" }, agentName: "Notes agent", onlyYou: false, answer, canAnswer: false }], [conversation]);
  const text = JSON.stringify(renderer.toJSON());
  expect(text).toContain("You answered: ");
  expect(text).toContain("Pizza");
  expect(text).toContain("Only you can see this");
  expect(text).toContain("Your seat code is 7731");
});

it("gives cards their own room so the stage, its filmstrip and names are never under them", () => {
  const overlaps = (a: typeof frame, b: typeof frame) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
  const phone = agentCardsLayout(frame, 240);
  expect(phone.cards).toEqual({ x: 0, y: 360, width: 390, height: 240 });
  expect(overlaps(phone.stage, phone.cards)).toBe(false);
  expect(agentCardsLayout(frame, 2_000).cards.height).toBe(270);
  const tablet = agentCardsLayout({ x: 0, y: 40, width: 1180, height: 700 }, 500);
  expect(tablet.cards).toMatchObject({ x: 860, width: 320, height: 700 });
  expect(overlaps(tablet.stage, tablet.cards)).toBe(false);
  expect(agentCardsLayout(frame, 0).stage).toEqual(frame);
});
