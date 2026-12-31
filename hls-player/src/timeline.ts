import { el } from "./dom.js";
import { formatTime } from "./format.js";
import { type MediaPlaylist, segmentIndexAt } from "./m3u8.js";

/** The seek bar, with what is buffered and a preview of the frame under the pointer. */
export class Timeline {
  readonly element: HTMLElement;
  /** True while the handle is being dragged. */
  scrubbing = false;
  /** Loads the preview images the first time they are needed. */
  loadThumbnails?: () => Promise<MediaPlaylist>;

  private bar = el("div", "hlsp-bar");
  private image = el("div", "hlsp-preview-image");
  private time = el("div", "hlsp-preview-time");
  private preview = el("div", "hlsp-preview", { "aria-hidden": true }, this.image, this.time);
  private thumbnails?: MediaPlaylist;

  constructor(
    private video: HTMLVideoElement,
    private seek: (time: number) => void,
  ) {
    this.element = el(
      "div",
      "hlsp-timeline",
      { role: "slider", tabindex: 0, "aria-label": "Seek", "aria-valuemin": 0 },
      this.bar,
      this.preview,
    );
    this.element.addEventListener("pointerenter", () => this.fetchThumbnails());
    this.element.addEventListener("pointermove", (event) => this.move(event));
    this.element.addEventListener("pointerleave", () => this.hidePreview());
    this.element.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || !this.duration) return;
      this.element.setPointerCapture(event.pointerId);
      this.scrubbing = true;
      this.fetchThumbnails();
      this.move(event);
    });
    this.element.addEventListener("pointerup", (event) => {
      if (!this.scrubbing) return;
      this.scrubbing = false;
      this.seek(this.timeAt(event));
      if (event.pointerType !== "mouse") this.hidePreview();
    });
    this.element.addEventListener("pointercancel", () => {
      this.scrubbing = false;
      this.hidePreview();
      this.update();
    });
  }

  update() {
    const { duration, video } = this;
    if (!this.scrubbing) this.setPlayed(video.currentTime);
    this.element.setAttribute("aria-valuemax", String(Math.floor(duration)));
    this.element.setAttribute("aria-valuenow", String(Math.floor(video.currentTime)));
    this.element.setAttribute(
      "aria-valuetext",
      `${formatTime(video.currentTime)} of ${formatTime(duration)}`,
    );
  }

  updateBuffered() {
    const { buffered } = this.video;
    const stops: string[] = [];
    for (let i = 0; i < buffered.length; i++) {
      const [from, to] = [buffered.start(i), buffered.end(i)].map((t) => `${(t / this.duration) * 100}%`);
      stops.push(`transparent ${from}, var(--hlsp-buffered) ${from} ${to}, transparent ${to}`);
    }
    const image = stops.length && this.duration ? `linear-gradient(to right, ${stops.join(", ")})` : "none";
    this.bar.style.setProperty("--buffered-image", image);
  }

  private get duration() {
    return Number.isFinite(this.video.duration) ? this.video.duration : 0;
  }

  private setPlayed(time: number) {
    this.element.style.setProperty("--played", String(this.duration ? time / this.duration : 0));
  }

  private timeAt(event: PointerEvent) {
    const { left, width } = this.bar.getBoundingClientRect();
    return Math.min(1, Math.max(0, (event.clientX - left) / width)) * this.duration;
  }

  private move(event: PointerEvent) {
    if (!this.duration || (event.pointerType !== "mouse" && !this.scrubbing)) return;
    const time = this.timeAt(event);
    if (this.scrubbing) this.setPlayed(time);
    this.time.textContent = formatTime(time);
    this.preview.classList.add("hlsp-visible");
    this.showThumbnail(time);
    // Keep the whole preview inside the player.
    const half = this.preview.offsetWidth / 2;
    const { width } = this.bar.getBoundingClientRect();
    const x = (time / this.duration) * width;
    this.preview.style.left = `${Math.min(Math.max(x, half), width - half)}px`;
  }

  private hidePreview() {
    if (!this.scrubbing) this.preview.classList.remove("hlsp-visible");
  }

  private fetchThumbnails() {
    const load = this.loadThumbnails;
    this.loadThumbnails = undefined;
    // Previews are optional, so a failure only means that there are none.
    load?.().then((playlist) => (this.thumbnails = playlist), () => {});
  }

  private showThumbnail(time: number) {
    const segments = this.thumbnails?.segments;
    const segment = segments?.[segmentIndexAt(segments, time)];
    this.image.hidden = !segment?.tiles;
    if (!segment?.tiles) return;
    const { width, height, columns, rows, interval } = segment.tiles;
    const last = columns * rows - 1;
    const tile = Math.min(last, Math.max(0, Math.floor((time - segment.start) / interval)));
    const { style } = this.image;
    style.width = `${width}px`;
    style.height = `${height}px`;
    style.backgroundImage = `url(${JSON.stringify(segment.url)})`;
    style.backgroundPosition = `${-(tile % columns) * width}px ${-Math.floor(tile / columns) * height}px`;
  }
}
