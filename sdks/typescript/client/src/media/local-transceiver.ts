import { simulcastUnsupported } from "./failure-policy";
import type { LocalTrackState } from "./local-publications";
import { firefoxCameraSimulcastUnsupported } from "./peer-connection";

// A shared screen is mostly slides, documents and code, and its track carries
// contentHint "detail", so the encoder keeps resolution and text sharp. 15 fps
// is enough for a slide change or a scrolling page, and the 1.2 Mbps cap stops
// each change from bursting to several Mbps on the sharer's uplink.
const SCREEN_ENCODING = { maxBitrate: 1_200_000, maxFramerate: 15 };

export function addLocalTransceiver(connection: RTCPeerConnection, state: LocalTrackState, cameraSimulcast: boolean): RTCRtpTransceiver {
  if (state.source === "screen") return connection.addTransceiver(state.track, { direction: "sendonly", sendEncodings: [{ ...SCREEN_ENCODING }] });
  if (state.source !== "camera" || !cameraSimulcast || firefoxCameraSimulcastUnsupported()) return connection.addTransceiver(state.track, { direction: "sendonly" });
  // h caps at 900 kbps: enough for a crisp 720p talking head, and it keeps a
  // class's uplinks and the SFU's packets per camera down. l carries 360p
  // at well under half of h, so a viewer on l costs meaningfully less.
  // Match a single-stream camera's temporal mode so h does not spend
  // its constrained uplink budget on extra temporal-layer overhead.
  const sendEncodings = [
    { rid: "h", scaleResolutionDownBy: 1, maxBitrate: 900_000, scalabilityMode: "L1T1" },
    { rid: "l", scaleResolutionDownBy: 2, maxBitrate: 350_000, scalabilityMode: "L1T1" },
  ];
  try {
    return connection.addTransceiver(state.track, {
      direction: "sendonly",
      sendEncodings,
    });
  } catch (error) {
    if (!simulcastUnsupported(error)) throw error;
    return connection.addTransceiver(state.track, { direction: "sendonly" });
  }
}
