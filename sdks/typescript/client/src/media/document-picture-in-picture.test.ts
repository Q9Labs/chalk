import { describe, expect, it } from "vitest";
import { documentPictureInPicturePublications, documentPictureInPictureTracks, FLOATING_PUBLICATION_ATTRIBUTE, observeDocumentPictureInPicture, type DocumentPictureInPictureHost } from "./document-picture-in-picture";
import { setVideoRenderSize, videoRenderSize } from "./video-render-size";
import { setVideoTileVisibility, VideoTileSubscriptions } from "./video-tile-visibility";

type FakeVideo = { srcObject: unknown; getAttribute?: (name: string) => string | null };

/** A Document Picture-in-Picture host whose window is a plain event target with a document that lists its videos. */
function fakePictureInPicture() {
  const host = Object.assign(new EventTarget(), { window: null as Window | null });
  const open = (videos: FakeVideo[] = []) => {
    const document = Object.assign(new EventTarget(), { querySelectorAll: () => videos.map((video) => ({ getAttribute: () => null, ...video })) });
    const view = Object.assign(new EventTarget(), { document }) as unknown as Window;
    host.window = view;
    host.dispatchEvent(new Event("enter"));
    return {
      view,
      videos,
      draw: (video: FakeVideo) => {
        videos.push(video);
        document.dispatchEvent(new Event("loadstart"));
      },
      close: () => {
        host.window = null;
        view.dispatchEvent(new Event("pagehide"));
      },
    };
  };
  return { host: host as DocumentPictureInPictureHost, open };
}

const track = (id: string) => ({ id, kind: "video" }) as MediaStreamTrack;
const stream = (...tracks: MediaStreamTrack[]) => ({ getVideoTracks: () => tracks });

describe("documentPictureInPictureTracks", () => {
  it("finds the video tracks drawn in the floating window and nothing once it closes", () => {
    const pip = fakePictureInPicture();
    expect(documentPictureInPictureTracks(pip.host)).toEqual([]);
    const camera = track("camera");
    const window = pip.open([{ srcObject: stream(camera) }, { srcObject: null }]);
    expect(documentPictureInPictureTracks(pip.host)).toEqual([camera]);
    window.close();
    expect(documentPictureInPictureTracks(pip.host)).toEqual([]);
  });

  it("is empty where the browser has no Document Picture-in-Picture", () => {
    expect(documentPictureInPictureTracks(undefined)).toEqual([]);
  });
});

describe("observeDocumentPictureInPicture", () => {
  it("reports the window opening, drawing a new video and closing, then stops after cleanup", () => {
    const pip = fakePictureInPicture();
    let changes = 0;
    const stop = observeDocumentPictureInPicture(() => void changes++, pip.host);
    const window = pip.open();
    expect(changes).toBe(1);
    window.draw({ srcObject: stream(track("speaker")) });
    expect(changes).toBe(2);
    window.close();
    expect(changes).toBe(3);
    stop();
    pip.open().draw({ srcObject: null });
    expect(changes).toBe(3);
  });

  it("watches a window that was already open when observation started", () => {
    const pip = fakePictureInPicture();
    const window = pip.open();
    let changes = 0;
    const stop = observeDocumentPictureInPicture(() => void changes++, pip.host);
    window.draw({ srcObject: null });
    window.close();
    expect(changes).toBe(2);
    stop();
  });
});

describe("setVideoRenderSize", () => {
  it("sizes the video for its largest renderer, so a small floating copy never lowers the call tile", () => {
    const shared = track("shared");
    const tile = {};
    const floating = {};
    setVideoRenderSize(shared, { width: 1280, height: 720 }, tile);
    setVideoRenderSize(shared, { width: 480, height: 270 }, floating);
    expect(videoRenderSize(shared)?.height).toBe(720);
    setVideoRenderSize(shared, null, floating);
    expect(videoRenderSize(shared)?.height).toBe(720);
    setVideoRenderSize(shared, null, tile);
    expect(videoRenderSize(shared)).toBeUndefined();
  });

  it("sizes for the renderers people can see, so a hidden call tab never holds a small floating window at the big layer", () => {
    const shared = track("hidden-tab");
    const page = { visibilityState: "visible" };
    const tile = { ownerDocument: page };
    const floating = { ownerDocument: { visibilityState: "visible" } };
    setVideoRenderSize(shared, { width: 1280, height: 720 }, tile);
    setVideoRenderSize(shared, { width: 400, height: 264 }, floating);
    expect(videoRenderSize(shared)?.height).toBe(720);
    page.visibilityState = "hidden";
    expect(videoRenderSize(shared)?.height).toBe(264);
    setVideoRenderSize(shared, null, floating);
    // With nothing visible, the hidden tile still names a size, so the video is not dropped.
    expect(videoRenderSize(shared)?.height).toBe(720);
    setVideoRenderSize(shared, null, tile);
  });

  it("keeps the single-renderer contract for callers that pass no renderer", () => {
    const single = track("single");
    setVideoRenderSize(single, { width: 320, height: 180 });
    setVideoRenderSize(single, { width: 640, height: 360 });
    expect(videoRenderSize(single)?.height).toBe(360);
    setVideoRenderSize(single, null);
    expect(videoRenderSize(single)).toBeUndefined();
  });
});

describe("floating publications", () => {
  const drawing = (id: string | null): FakeVideo => ({ srcObject: null, getAttribute: (name) => (name === FLOATING_PUBLICATION_ATTRIBUTE ? id : null) });

  it("names the remote publications the floating window draws, and none once it closes", () => {
    const pip = fakePictureInPicture();
    expect(documentPictureInPicturePublications(pip.host).size).toBe(0);
    const window = pip.open([drawing("pub-speaker"), drawing(null)]);
    expect([...documentPictureInPicturePublications(pip.host)]).toEqual(["pub-speaker"]);
    window.close();
    expect(documentPictureInPicturePublications(pip.host).size).toBe(0);
  });

  it("keeps pulling a floating publication while the tab is hidden, and lets it close once the window stops drawing it", () => {
    const now = 1_000_000;
    const tiles = new VideoTileSubscriptions(false, now, 250);
    setVideoTileVisibility("pub-floating", { width: 640, height: 360 });
    setVideoTileVisibility("pub-grid", { width: 640, height: 360 });
    tiles.page(true, now);
    const later = now + 60_000;
    const pulled = new Set(["pub-floating", "pub-grid"]);
    expect([...tiles.select(later, ["pub-floating", "pub-grid"], pulled, false, new Set(["pub-floating"])).wanted]).toEqual(["pub-floating"]);
    expect(tiles.select(later, ["pub-floating"], pulled, false, new Set()).wanted.size).toBe(0);
  });

  it("pulls a floating publication that the hidden tab had already closed", () => {
    const now = 2_000_000;
    const tiles = new VideoTileSubscriptions(true, now, 250);
    setVideoTileVisibility("pub-late-speaker", { width: 640, height: 360 });
    const later = now + 60_000;
    expect(tiles.select(later, ["pub-late-speaker"], new Set(), false, new Set()).wanted.size).toBe(0);
    expect(tiles.select(later, ["pub-late-speaker"], new Set(), false, new Set(["pub-late-speaker"])).wanted.has("pub-late-speaker")).toBe(true);
  });
});
