import { HOST, PEOPLE, liveSnapshot, type Person } from "./fixtures";
import { Live } from "./live";
import type { CallState } from "./states";

const nora: Person = PEOPLE[0]!;
const akash: Person = PEOPLE[1]!;
const sofia: Person = PEOPLE[2]!;
const malik: Person = PEOPLE[3]!;
const priya: Person = PEOPLE[4]!;
const eli: Person = PEOPLE[5]!;
const june: Person = PEOPLE[6]!;
const popOut = { click: "Pop out call" } as const;

/** The floating call window (Document Picture-in-Picture). Each state opens it from the header, as a person would. */
export const POP_OUT_STATES: readonly CallState[] = [
  {
    id: "pop-out-speaker",
    title: "Pop-out: speaker on camera",
    actions: [popOut],
    render: () => <Live initialColorScheme="dark" snapshot={liveSnapshot({ self: { camera: true, microphone: false }, capabilities: HOST, recording: true, others: [{ ...nora, camera: true, microphone: true, speaking: true }, { ...akash, camera: true }, sofia] })} />,
  },
  {
    id: "pop-out-avatar-light",
    title: "Pop-out: speaker with camera off, light",
    actions: [popOut],
    render: () => (
      <Live
        initialColorScheme="light"
        snapshot={liveSnapshot({
          self: { camera: true, microphone: true },
          others: [
            { ...akash, camera: false, microphone: true, speaking: true },
            { ...nora, camera: true },
          ],
        })}
      />
    ),
  },
  {
    id: "pop-out-muted-avatar",
    title: "Pop-out: muted speaker with camera off, dark",
    actions: [popOut],
    render: () => <Live initialColorScheme="dark" snapshot={liveSnapshot({ self: { camera: false, microphone: true }, others: [{ ...sofia, camera: false, microphone: false }] })} />,
  },
  {
    id: "pop-out-alone",
    title: "Pop-out: waiting alone",
    actions: [popOut],
    render: () => <Live initialColorScheme="dark" snapshot={liveSnapshot({ self: { camera: true, microphone: true }, capabilities: HOST, others: [] })} />,
  },
  {
    id: "pop-out-alone-muted-light",
    title: "Pop-out: waiting alone, muted with camera off, light",
    actions: [popOut],
    render: () => <Live initialColorScheme="light" snapshot={liveSnapshot({ self: { camera: false, microphone: false }, others: [] })} />,
  },
  {
    id: "pop-out-two",
    title: "Pop-out: one other person, with the self view",
    actions: [popOut],
    render: () => <Live initialColorScheme="dark" snapshot={liveSnapshot({ self: { camera: true, microphone: true }, others: [{ ...nora, camera: true, speaking: true }] })} />,
  },
  {
    id: "pop-out-three",
    title: "Pop-out: two others side by side",
    actions: [popOut],
    render: () => (
      <Live
        initialColorScheme="dark"
        snapshot={liveSnapshot({
          self: { camera: true, microphone: true },
          others: [
            { ...nora, camera: true, speaking: true },
            { ...akash, camera: false, microphone: false },
          ],
        })}
      />
    ),
  },
  {
    id: "pop-out-five",
    title: "Pop-out: four others in a grid, light",
    actions: [popOut],
    render: () => (
      <Live
        initialColorScheme="light"
        snapshot={liveSnapshot({
          self: { camera: true, microphone: true },
          others: [
            { ...nora, camera: true },
            { ...akash, camera: true, speaking: true },
            { ...sofia, camera: false },
            { ...malik, camera: true, microphone: false },
          ],
        })}
      />
    ),
  },
  {
    id: "pop-out-eight",
    title: "Pop-out: seven others, four seats, and +3 with a raised hand among them",
    actions: [popOut],
    render: () => (
      <Live
        initialColorScheme="dark"
        snapshot={liveSnapshot({
          self: { camera: true, microphone: true },
          others: [
            { ...nora, camera: true, speaking: true },
            { ...akash, camera: true },
            { ...sofia, camera: false },
            { ...malik, camera: true, handRaised: true },
            { ...priya, camera: true, handRaised: true },
            { ...eli, camera: false, handRaised: true },
            { ...june, camera: true, handRaised: true },
          ],
        })}
      />
    ),
  },
  {
    id: "pop-out-tile-reaction",
    title: "Pop-out: a reaction on its sender's tile",
    actions: [popOut],
    render: () => {
      const snapshot = liveSnapshot({
        self: { camera: true, microphone: true },
        others: [
          { ...nora, camera: true },
          { ...akash, camera: true, speaking: true },
          { ...sofia, camera: false },
        ],
      });
      // A tile shows a reaction for two seconds; this one is stamped ahead so it is still up once the window opens.
      const at = (offset: number) => new Date(Date.now() + 60_000 + offset).toISOString();
      const sent = (id: string) => ({ eventId: id, participantId: "nora", displayName: "Nora Patel", reaction: "🎉" as const, occurredAt: at(0), expiresAt: at(5_000) });
      return <Live initialColorScheme="light" snapshot={{ ...snapshot, reactions: { active: [sent("r1"), sent("r2")] } }} />;
    },
  },
  {
    id: "pop-out-hand-raised",
    title: "Pop-out: the local person's hand is up",
    actions: [popOut],
    render: () => (
      <Live
        initialColorScheme="dark"
        snapshot={liveSnapshot({
          self: { camera: true, microphone: true, handRaised: true },
          others: [
            { ...nora, camera: true, speaking: true },
            { ...akash, camera: true },
          ],
        })}
      />
    ),
  },
  {
    id: "pop-out-screen",
    title: "Pop-out: shared screen",
    actions: [popOut],
    render: () => <Live initialColorScheme="light" snapshot={liveSnapshot({ self: { camera: true, microphone: true }, recording: true, others: [{ ...nora, camera: true, sharing: true }, { ...akash, camera: true, speaking: true }, sofia] })} />,
  },
];
