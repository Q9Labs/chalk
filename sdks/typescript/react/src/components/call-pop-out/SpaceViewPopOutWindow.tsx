import { useCan, useMedia, useReactions, useSelf, useSpaceClient } from "../../bindings/hooks";
import type { MediaCommandAction, MediaCommandSource } from "../control-bar/command-failure";
import { mediaToggleTarget } from "../control-bar/media-toggle";
import type { Participant } from "../participant-grid/ParticipantGrid";
import type { Reaction } from "@q9labsai/chalk-client";
import { CallPopOutWindow, type CallPopOutWindowProps, type PopOutMediaControl, type PopOutReactions, type PopOutTimeLimit } from "./CallPopOutWindow";

/** What the call view hands its floating window. The window reads the devices and reactions from the call itself. */
export interface SpaceViewPopOutContent {
  readonly tiles: readonly Participant[];
  readonly pinnedId: string | null;
  readonly avatar: CallPopOutWindowProps["avatar"];
  /** The call's quick reactions and raised hands are on (each person's own permission is read from the call). */
  readonly reactionsEnabled: boolean;
  readonly handRaiseEnabled: boolean;
  readonly onLeave?: () => void;
  /** The call's command runner, so a refused device or reaction in the window reports like one in the dock. */
  readonly runCommand: (command: () => Promise<unknown>, source?: MediaCommandSource, action?: MediaCommandAction) => Promise<void>;
  /** The last minutes before the call's time limit, with the host's button to add time. */
  readonly timeLimit?: PopOutTimeLimit;
}

export interface SpaceViewPopOutWindowProps extends SpaceViewPopOutContent {
  readonly live: boolean;
  readonly view: Window;
  readonly colorScheme: "dark" | "light";
  readonly onBack: () => void;
}

/**
 * The call's floating window wired to the call: the dock's microphone and camera state and commands, the dock tray's
 * reactions, and the reactions people send, for their tiles. It loads with the window, so a call that never floats carries none of this wiring.
 */
export function SpaceViewPopOutWindow({ live, reactionsEnabled, handRaiseEnabled, runCommand, ...window }: SpaceViewPopOutWindowProps): React.JSX.Element {
  const client = useSpaceClient();
  const { local } = useMedia();
  const self = useSelf();
  const canReact = useCan("sendReaction");
  const canRaiseHand = useCan("raiseHand");
  const { active } = useReactions();
  const media = (source: "microphone" | "camera"): PopOutMediaControl => {
    const state = local[source].state;
    const target = mediaToggleTarget(state, live);
    const enable = source === "microphone" ? client.media.setMicrophoneEnabled : client.media.setCameraEnabled;
    // "requesting" is the dock's busy state, so both buttons trace the same outline while a device starts.
    return { on: state === "enabled", busy: state === "requesting", onToggle: target === undefined ? undefined : () => void runCommand(() => enable.call(client.media, target), source, target ? "start" : "stop") };
  };
  return <CallPopOutWindow {...window} activeReactions={active} microphone={media("microphone")} camera={media("camera")} reactions={callReactions({ client, runCommand, handRaised: self.handRaised, canReact: reactionsEnabled && canReact, canRaiseHand: handRaiseEnabled && canRaiseHand })} />;
}

interface CallReactionOptions {
  readonly client: { readonly reactions: { send(reaction: Reaction): Promise<unknown> }; readonly participants: { raiseHand(): Promise<unknown>; lowerHand(): Promise<unknown> } };
  readonly runCommand: (command: () => Promise<unknown>) => Promise<void>;
  readonly handRaised: boolean;
  /** Reactions are on for this call and this person may send them. */
  readonly canReact: boolean;
  /** Raised hands are on for this call and this person may raise one. */
  readonly canRaiseHand: boolean;
}

/** The window's reactions and raised hand, sent through the call's command runner exactly as the dock's tray sends them. */
function callReactions({ client, runCommand, handRaised, canReact, canRaiseHand }: CallReactionOptions): PopOutReactions | undefined {
  const send = (reaction: Reaction) => void runCommand(() => client.reactions.send(reaction));
  const toggleHand = () => void runCommand(() => (handRaised ? client.participants.lowerHand() : client.participants.raiseHand()));
  return canReact ? { onSelect: send, handRaised, onToggleHand: canRaiseHand ? toggleHand : undefined } : undefined;
}
