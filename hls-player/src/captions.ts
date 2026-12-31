import { el } from "./dom.js";
import { trackName } from "./format.js";
import type { Cue } from "./vtt.js";

type CaptionTrack = {
  label: string;
  language: string;
  textTrack: TextTrack;
  load?: () => Promise<Cue[]>;
};

/** Shows subtitles as page text, so they can be resized and never sit under the controls. */
export class Captions {
  readonly element = el("div", "hlsp-captions", { "aria-hidden": true });
  tracks: CaptionTrack[] = [];
  selected = -1;

  constructor(
    private video: HTMLVideoElement,
    private onError: (message: string) => void,
  ) {
    // The iPhone's own fullscreen player covers the page, so it has to draw them itself.
    video.addEventListener("webkitbeginfullscreen", () => this.setMode("showing"));
    video.addEventListener("webkitendfullscreen", () => this.setMode("hidden"));
  }

  add(name: string, language: string | undefined, load: () => Promise<Cue[]>) {
    const label = trackName(name, language);
    const textTrack = this.video.addTextTrack("subtitles", label, language ?? "");
    textTrack.mode = "disabled";
    this.track({ label, language: language ?? "", textTrack, load });
  }

  /** Uses the tracks that the browser found by itself. */
  addNative() {
    for (const textTrack of this.video.textTracks) {
      if (textTrack.kind === "metadata" || this.tracks.some((t) => t.textTrack === textTrack)) continue;
      textTrack.mode = "disabled";
      const { label, language } = textTrack;
      this.track({ label: trackName(label || language, language), language, textTrack });
    }
  }

  async select(index: number) {
    this.setMode("disabled");
    this.selected = index;
    this.setMode("hidden");
    this.render();
    const track = this.tracks[index];
    if (!track?.load) return;
    const { load } = track;
    track.load = undefined;
    try {
      for (const { start, end, text } of await load()) {
        track.textTrack.addCue(new VTTCue(start, end, text));
      }
    } catch {
      track.load = load;
      if (this.selected === index) this.onError("The captions could not be loaded");
    }
  }

  private track(track: CaptionTrack) {
    track.textTrack.addEventListener("cuechange", () => this.render());
    this.tracks.push(track);
  }

  private setMode(mode: TextTrackMode) {
    const track = this.tracks[this.selected];
    if (track) track.textTrack.mode = mode;
  }

  private render() {
    const cues = this.tracks[this.selected]?.textTrack.activeCues ?? [];
    this.element.replaceChildren(
      ...Array.from(cues, (cue) => {
        const line = el("div");
        // Keeps only the formatting that WebVTT allows, never arbitrary HTML.
        line.append(el("span", "", {}, (cue as VTTCue).getCueAsHTML()));
        return line;
      }),
    );
  }
}
