import { simulcastUnsupported } from "./failure-policy";
import type { LocalTrackState } from "./local-publications";
import { firefoxCameraSimulcastUnsupported } from "./peer-connection";

// A shared screen is mostly slides, documents and code, and its track carries
// contentHint "detail", so the encoder keeps resolution and text sharp. 15 fps
// is enough for a slide change or a scrolling page, and the 1.2 Mbps cap stops
// each change from bursting to several Mbps on the sharer's uplink.
const SCREEN_ENCODING = { maxBitrate: 1_200_000, maxFramerate: 15 };

// The most a camera's full picture sends, however the device publishes it. 900 kbps is
// enough for a crisp 720p talking head, and it keeps a class's uplinks and the SFU's
// packets per camera down. Left unset, a browser or phone picks its own limit, which is
// about 2.5 Mbps at 720p.
const CAMERA_MAX_BITRATE = 900_000;

// l carries 360p at well under half of h, so a viewer on l costs meaningfully less.
// Match a single-stream camera's temporal mode so h does not spend
// its constrained uplink budget on extra temporal-layer overhead.
const CAMERA_LAYERS = [
  { rid: "h", scaleResolutionDownBy: 1, maxBitrate: CAMERA_MAX_BITRATE, scalabilityMode: "L1T1" },
  { rid: "l", scaleResolutionDownBy: 2, maxBitrate: 350_000, scalabilityMode: "L1T1" },
];

export function addLocalTransceiver(connection: RTCPeerConnection, state: LocalTrackState, cameraSimulcast: boolean): RTCRtpTransceiver {
  if (state.source === "camera") return addCameraTransceiver(connection, state.track, cameraSimulcast && !firefoxCameraSimulcastUnsupported());
  if (state.source === "screen") return connection.addTransceiver(state.track, { direction: "sendonly", sendEncodings: [{ ...SCREEN_ENCODING }] });
  return connection.addTransceiver(state.track, { direction: "sendonly" });
}

function addCameraTransceiver(connection: RTCPeerConnection, track: MediaStreamTrack, simulcast: boolean): RTCRtpTransceiver {
  if (simulcast) {
    try {
      return connection.addTransceiver(track, { direction: "sendonly", sendEncodings: CAMERA_LAYERS.map((layer) => ({ ...layer })) });
    } catch (error) {
      if (!simulcastUnsupported(error)) throw error;
    }
  }
  return connection.addTransceiver(track, { direction: "sendonly", sendEncodings: [{ maxBitrate: CAMERA_MAX_BITRATE }] });
}
