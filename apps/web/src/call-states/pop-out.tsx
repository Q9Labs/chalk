import { HOST, PEOPLE, liveSnapshot, type Person } from "./fixtures";
import { Live } from "./live";
import type { CallState } from "./states";

const nora: Person = PEOPLE[0]!;
const akash: Person = PEOPLE[1]!;
const sofia: Person = PEOPLE[2]!;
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
    id: "pop-out-screen",
    title: "Pop-out: shared screen",
    actions: [popOut],
    render: () => <Live initialColorScheme="light" snapshot={liveSnapshot({ self: { camera: true, microphone: true }, recording: true, others: [{ ...nora, camera: true, sharing: true, speaking: true }, akash] })} />,
  },
];
