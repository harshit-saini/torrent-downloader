import { Bandwidth } from "./bandwidth.js";
import { rangeAt } from "./buffer.js";
import { Captions } from "./captions.js";
import { el, iconButton, setButton } from "./dom.js";
import { Engine } from "./engine.js";
import { formatBitrate, formatTime, levelName, trackName } from "./format.js";
import { UnsupportedError } from "./m3u8.js";
import { Menu, type MenuItem, type MenuPage } from "./menu.js";
import { HttpError } from "./network.js";
import { loadPosition, loadPreferences, savePosition, savePreferences } from "./storage.js";
import { Timeline } from "./timeline.js";

export type PlayerOptions = {
  /** Address of the stream's master playlist. */
  src: string;
  title?: string;
  poster?: string;
  /** Browsers block sound until the visitor has used the page, so this may start muted or not at all. */
  autoplay?: boolean;
  loop?: boolean;
  /** Where to start, in seconds. Overrides the remembered position. */
  startTime?: number;
  /** Remembers how far this video was watched under this name. */
  storageKey?: string;
  /** Use "page" when the player is the main thing on the page. Default: "focus". */
  hotkeys?: "focus" | "page";
  onReady?: (player: Player) => void;
  onEnded?: () => void;
  onError?: (error: Error) => void;
};

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
const CAPTION_SIZES: [string, number][] = [["Small", 0.75], ["Medium", 1], ["Large", 1.4], ["Very large", 1.8]];
const HIDE_AFTER_MS = 3000;
const NATIVE_HLS = "application/vnd.apple.mpegurl";

const SHORTCUTS = [
  ["Space or K", "Play or pause"],
  ["← →", "Back or forward 5 seconds"],
  ["J L", "Back or forward 10 seconds"],
  ["↑ ↓", "Volume"],
  ["0 to 9", "Jump to a part of the video"],
  [", .", "Previous or next frame while paused"],
  ["< >", "Slower or faster"],
  ["M", "Mute"],
  ["C", "Captions"],
  ["F", "Fullscreen"],
  ["I", "Picture in picture"],
  ["?", "Show or hide this list"],
];

type WebKitVideo = HTMLVideoElement & {
  webkitEnterFullscreen?: () => void;
  audioTracks?: ArrayLike<{ enabled: boolean; label: string; language: string }>;
};

/** An HLS video player. It fills the container element and removes itself with destroy(). */
export class Player {
  readonly root: HTMLElement;
  readonly video: WebKitVideo = el("video", "", { playsinline: true, preload: "auto" });

  private preferences = loadPreferences();
  private bandwidth = new Bandwidth(this.preferences.bandwidth);
  /** Missing when the browser plays the stream by itself, as on iPhones. */
  private engine?: Engine;
  private listeners = new AbortController();
  private captions = new Captions(this.video, (message) => this.toast(message));
  private timeline = new Timeline(this.video, (time) => this.seek(time));
  private menu = new Menu(() => this.settingsButton.focus());
  private failed = false;
  private hideTimer = 0;
  private toastTimer = 0;
  private lastTap = 0;
  private lastSaved = 0;

  private playButton = iconButton("play", "Play", () => this.togglePlay());
  private bigPlayButton = iconButton("play", "Play video", () => {
    this.togglePlay();
    // The button disappears, and the shortcuts need the focus to stay in the player.
    this.root.focus({ preventScroll: true });
  });
  private muteButton = iconButton("volume", "Mute", () => this.toggleMute());
  private volumeSlider = el("input", "hlsp-volume", { type: "range", min: 0, max: 1, step: 0.05, "aria-label": "Volume" });
  private captionsButton = iconButton("captions", "Captions", () => this.toggleCaptions());
  private settingsButton = iconButton("settings", "Settings", () => this.toggleSettings());
  private pipButton = iconButton("pip", "Picture in picture", () => this.togglePip());
  private fullscreenButton = iconButton("fullscreen", "Fullscreen", () => this.toggleFullscreen());
  private clock = el("button", "hlsp-clock", { type: "button", title: "Show time left" });
  private showTimeLeft = false;
  private message = el("div", "hlsp-toast", { role: "status" });
  private errorBox = el("div", "hlsp-error", { role: "alert", hidden: true });
  private stats = el("dl", "hlsp-stats", { hidden: true });
  private help = el("div", "hlsp-help", { hidden: true });

  constructor(
    container: HTMLElement,
    private options: PlayerOptions,
  ) {
    const { video } = this;
    if (options.poster) video.poster = options.poster;
    video.loop = options.loop ?? false;
    video.volume = this.preferences.volume;
    video.muted = this.preferences.muted;

    this.bigPlayButton.classList.add("hlsp-big-play");
    this.help.append(
      el("h2", "", {}, "Keyboard shortcuts"),
      el("dl", "", {}, ...SHORTCUTS.flatMap(([keys, action]) => [el("dt", "", {}, keys), el("dd", "", {}, action)])),
    );
    this.pipButton.hidden = !document.pictureInPictureEnabled;
    this.captionsButton.hidden = true;

    const controls = el(
      "div",
      "hlsp-controls",
      {},
      this.timeline.element,
      el(
        "div",
        "hlsp-buttons",
        {},
        this.playButton,
        iconButton("back", "Back 10 seconds", () => this.skip(-10)),
        iconButton("forward", "Forward 10 seconds", () => this.skip(10)),
        el("div", "hlsp-volume-group", {}, this.muteButton, this.volumeSlider),
        this.clock,
        el("div", "hlsp-space"),
        this.captionsButton,
        this.settingsButton,
        this.pipButton,
        this.fullscreenButton,
      ),
    );
    this.root = el(
      "div",
      "hlsp hlsp-new hlsp-loading",
      { tabindex: 0, role: "region", "aria-label": options.title ? `Video: ${options.title}` : "Video player" },
      video,
      this.captions.element,
      el("div", "hlsp-spinner", { "aria-hidden": true }),
      this.bigPlayButton,
      ...(options.title ? [el("div", "hlsp-title", {}, options.title)] : []),
      controls,
      this.menu.element,
      this.stats,
      this.help,
      this.message,
      this.errorBox,
    );
    this.setCaptionSize(this.preferences.captionSize);
    this.listen();
    container.append(this.root);
    this.load(options.startTime ?? (options.storageKey ? loadPosition(options.storageKey) : 0));
  }

  // --- Public controls ---

  play() {
    return this.video.play().catch(() => {});
  }

  pause() {
    this.video.pause();
  }

  togglePlay() {
    if (this.failed) this.reload();
    else if (this.video.paused || this.video.ended) this.play();
    else this.pause();
  }

  seek(time: number) {
    const end = Number.isFinite(this.video.duration) ? this.video.duration : time;
    this.video.currentTime = Math.min(Math.max(0, time), end);
  }

  skip(seconds: number) {
    this.seek(this.video.currentTime + seconds);
    this.toast(seconds < 0 ? `Back ${-seconds} s` : `Forward ${seconds} s`);
  }

  setSpeed(speed: number) {
    this.video.playbackRate = speed;
    savePreferences({ speed });
  }

  toggleMute() {
    this.video.muted = !this.video.muted;
    if (!this.video.muted && !this.video.volume) this.video.volume = 0.5;
  }

  toggleCaptions() {
    const { tracks, selected } = this.captions;
    if (!tracks.length) return;
    this.selectCaptions(selected >= 0 ? -1 : this.preferredCaptions());
    this.toast(this.captions.selected < 0 ? "Captions off" : `Captions: ${tracks[this.captions.selected].label}`);
  }

  async toggleFullscreen() {
    try {
      if (document.fullscreenElement === this.root) await document.exitFullscreen();
      else if (this.root.requestFullscreen) await this.root.requestFullscreen();
      else this.video.webkitEnterFullscreen?.();
    } catch {
      this.toast("Fullscreen is not available here");
    }
  }

  async togglePip() {
    try {
      if (document.pictureInPictureElement === this.video) await document.exitPictureInPicture();
      else await this.video.requestPictureInPicture();
    } catch {
      this.toast("Picture in picture is not available yet");
    }
  }

  destroy() {
    this.savePosition();
    this.listeners.abort();
    clearTimeout(this.hideTimer);
    clearTimeout(this.toastTimer);
    this.engine?.destroy();
    this.video.pause();
    this.video.removeAttribute("src");
    this.video.load();
    this.root.remove();
    if ("mediaSession" in navigator && this.options.title) navigator.mediaSession.metadata = null;
  }

  // --- Loading ---

  private async load(startTime: number, playing = this.options.autoplay ?? false) {
    const { video, options } = this;
    this.failed = false;
    this.errorBox.hidden = true;
    this.root.classList.add("hlsp-loading");
    video.addEventListener("loadedmetadata", () => {
      video.playbackRate = this.preferences.speed;
      if (startTime > 10 && options.startTime === undefined) this.toast(`Continuing at ${formatTime(startTime)}`);
    }, { once: true, signal: this.listeners.signal });

    // This absolute address also resolves the relative addresses inside the playlist.
    const url = new URL(options.src, document.baseURI).href;
    try {
      if (!Engine.isSupported()) throw new UnsupportedError("This browser cannot play this video");
      const engine = new Engine({
        video,
        url,
        startTime,
        bandwidth: this.bandwidth,
        onError: (error) => this.engine === engine && this.fail(error),
      });
      this.engine = engine;
      await engine.load();
      if (this.listeners.signal.aborted) return;
      this.onEngineReady(engine);
    } catch (error) {
      if (this.listeners.signal.aborted) return;
      if (!(error instanceof UnsupportedError) || !video.canPlayType(NATIVE_HLS)) return this.fail(error);
      this.engine?.destroy();
      this.engine = undefined;
      video.src = url;
      if (startTime) video.currentTime = startTime;
    }
    if (playing) this.play();
    options.onReady?.(this);
  }

  private onEngineReady(engine: Engine) {
    // After a reload the caption tracks from the first time are still there.
    if (!this.captions.tracks.length) {
      for (const track of engine.subtitleTracks) {
        this.captions.add(track.name, track.language, () => (this.engine ?? engine).loadSubtitles(track));
      }
    }
    this.onCaptionTracks();
    const { thumbnailsUrl } = engine;
    if (thumbnailsUrl) this.timeline.loadThumbnails = () => engine.playlist(thumbnailsUrl);
  }

  private onCaptionTracks() {
    this.captionsButton.hidden = !this.captions.tracks.length;
    if (this.preferences.captions !== null && this.captions.tracks.length && this.captions.selected < 0) {
      this.selectCaptions(this.preferredCaptions());
    }
  }

  private reload() {
    const playing = !this.root.classList.contains("hlsp-new");
    const time = this.video.currentTime;
    this.engine?.destroy();
    this.engine = undefined;
    this.load(time, playing);
  }

  private fail(reason: unknown) {
    if (this.failed) return;
    this.failed = true;
    const error = reason instanceof Error ? reason : new Error(String(reason));
    let text = error.message;
    if (error instanceof HttpError) {
      text = [401, 403].includes(error.status) ? "You no longer have access to this video." : "This video could not be loaded.";
    } else if (error instanceof TypeError) {
      text = "The connection was lost.";
    }
    const button = el("button", "hlsp-retry", { type: "button" }, "Try again");
    button.addEventListener("click", () => this.reload());
    this.errorBox.replaceChildren(el("p", "", {}, text), button);
    this.errorBox.hidden = false;
    this.root.classList.remove("hlsp-loading");
    this.options.onError?.(error);
  }

  // --- Events ---

  private listen() {
    const { video, root } = this;
    const { signal } = this.listeners;
    const on = (target: EventTarget, types: string, handler: (event: any) => void) => {
      for (const type of types.split(" ")) target.addEventListener(type, handler, { signal });
    };

    on(video, "play pause ended", () => this.updatePlaying());
    on(video, "playing", () => root.classList.remove("hlsp-new"));
    on(video, "waiting seeking", () => root.classList.add("hlsp-loading"));
    on(video, "canplay playing seeked", () => root.classList.remove("hlsp-loading"));
    on(video, "timeupdate durationchange seeking", () => {
      this.timeline.update();
      this.updateClock();
      if (Date.now() - this.lastSaved > 5000) this.savePosition();
    });
    on(video, "progress timeupdate seeked", () => this.timeline.updateBuffered());
    on(video, "volumechange", () => this.updateVolume());
    on(video, "ended", () => {
      this.savePosition();
      this.options.onEnded?.();
    });
    on(video, "error", () => {
      if (video.error && (video.currentSrc || video.src)) this.fail(new Error("This video could not be played."));
    });
    on(video.textTracks, "addtrack", () => {
      if (this.engine) return;
      this.captions.addNative();
      this.onCaptionTracks();
    });

    on(this.volumeSlider, "input", () => {
      video.volume = Number(this.volumeSlider.value);
      video.muted = !video.volume;
    });
    on(this.clock, "click", () => {
      this.showTimeLeft = !this.showTimeLeft;
      this.clock.title = this.showTimeLeft ? "Show time played" : "Show time left";
      this.updateClock();
    });

    on(video, "click", (event: PointerEvent) => this.onTap(event));
    on(video, "dblclick", (event: PointerEvent) => {
      if (event.pointerType !== "touch") this.toggleFullscreen();
    });
    on(root, "pointermove pointerdown keydown", (event: Event) => {
      const isTouch = (event as PointerEvent).pointerType === "touch";
      if (!isTouch || event.target !== video) this.showControls();
    });
    // A tap moves the focus too, but `onTap` decides what that does to the controls.
    on(root, "focusin", (event: Event) => {
      if ((event.target as Element).matches(":focus-visible")) this.showControls();
    });
    on(root, "pointerleave", (event: PointerEvent) => {
      if (event.pointerType === "mouse") this.hideControls();
    });
    on(document, "pointerdown", (event: Event) => {
      const target = event.target as Node;
      if (!this.menu.element.contains(target) && !this.settingsButton.contains(target)) this.menu.close();
    });
    on(document, "fullscreenchange", () => {
      const active = document.fullscreenElement === root;
      root.classList.toggle("hlsp-fullscreen", active);
      setButton(this.fullscreenButton, active ? "exitFullscreen" : "fullscreen", active ? "Exit fullscreen" : "Fullscreen");
    });
    on(this.options.hotkeys === "page" ? document : root, "keydown", (event) => this.onKey(event));
    on(window, "online", () => this.failed && this.reload());
    on(window, "pagehide", () => this.savePosition());

    const statsTimer = setInterval(() => this.updateStats(), 1000);
    signal.addEventListener("abort", () => clearInterval(statsTimer));
    this.setMediaSession();
    this.updateVolume();
    this.updateClock();
  }

  /** A mouse click plays or pauses. A tap shows the controls, and a double tap skips. */
  private onTap(event: PointerEvent) {
    if (this.menu.isOpen) return this.menu.close();
    if (event.pointerType !== "touch") return this.togglePlay();
    const now = Date.now();
    const isDouble = now - this.lastTap < 300;
    this.lastTap = isDouble ? 0 : now;
    if (isDouble) {
      const { left, width } = this.root.getBoundingClientRect();
      const position = (event.clientX - left) / width;
      if (position < 0.35) this.skip(-10);
      else if (position > 0.65) this.skip(10);
      else this.togglePlay();
    } else if (this.root.classList.contains("hlsp-idle")) {
      this.showControls();
    } else {
      this.hideControls();
    }
  }

  private onKey(event: KeyboardEvent) {
    const target = event.target as HTMLElement;
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
    if (target.closest("input:not([type=range]), textarea, select, [contenteditable]")) return;
    // Leave the keys of the focused control alone.
    if (event.key === " " && target.closest("button, a")) return;
    if (target.closest("input[type=range]") && event.key.startsWith("Arrow")) return;

    const { video } = this;
    const actions: Record<string, () => void> = {
      " ": () => this.togglePlay(),
      k: () => this.togglePlay(),
      arrowleft: () => this.skip(-5),
      arrowright: () => this.skip(5),
      j: () => this.skip(-10),
      l: () => this.skip(10),
      arrowup: () => this.changeVolume(0.05),
      arrowdown: () => this.changeVolume(-0.05),
      home: () => this.seek(0),
      end: () => this.seek(video.duration),
      m: () => this.toggleMute(),
      c: () => this.toggleCaptions(),
      f: () => this.toggleFullscreen(),
      i: () => this.togglePip(),
      "<": () => this.stepSpeed(-1),
      ">": () => this.stepSpeed(1),
      "?": () => (this.help.hidden = !this.help.hidden),
    };
    if (video.paused) {
      actions[","] = () => this.seek(video.currentTime - 1 / 24);
      actions["."] = () => this.seek(video.currentTime + 1 / 24);
    }
    if (!this.help.hidden) actions.escape = () => (this.help.hidden = true);
    let action = actions[event.key.toLowerCase()];
    if (/^\d$/.test(event.key)) action = () => this.seek((video.duration * Number(event.key)) / 10);
    if (!action) return;
    event.preventDefault();
    action();
  }

  private setMediaSession() {
    const { title } = this.options;
    if (!("mediaSession" in navigator) || !title) return;
    navigator.mediaSession.metadata = new MediaMetadata({ title });
    navigator.mediaSession.setActionHandler("seekbackward", () => this.skip(-10));
    navigator.mediaSession.setActionHandler("seekforward", () => this.skip(10));
  }

  // --- Settings ---

  private toggleSettings() {
    if (this.menu.isOpen) this.menu.close();
    else this.menu.open(() => this.settingsPage());
  }

  private settingsPage(): MenuPage {
    const { engine, captions, video } = this;
    const items: MenuItem[] = [];
    const page = (title: string, choices: MenuItem[]) => ({ title, items: choices });

    if (engine && engine.levels.length > 1) {
      const name = (index: number) => (index < 0 ? "" : levelName(engine.levels[index]));
      const automatic = `Auto${engine.playingLevel >= 0 ? ` (${name(engine.playingLevel)})` : ""}`;
      items.push({
        label: "Quality",
        value: engine.chosenLevel < 0 ? automatic : name(engine.chosenLevel),
        select: () =>
          page("Quality", [
            { label: "Auto", checked: engine.chosenLevel < 0, select: () => engine.setLevel(-1) },
            ...engine.levels
              .map((level, index) => ({
                label: levelName(level),
                value: formatBitrate(level.bitrate),
                checked: engine.chosenLevel === index,
                select: () => engine.setLevel(index),
              }))
              .reverse(),
          ]),
      });
    }

    const audio = this.audioChoices();
    if (audio.length > 1) {
      items.push({
        label: "Audio",
        value: audio.find((choice) => choice.checked)?.label,
        select: () => page("Audio", audio),
      });
    }

    if (captions.tracks.length) {
      items.push({
        label: "Captions",
        value: captions.tracks[captions.selected]?.label ?? "Off",
        select: () =>
          page("Captions", [
            { label: "Off", checked: captions.selected < 0, select: () => this.selectCaptions(-1) },
            ...captions.tracks.map(({ label }, index) => ({
              label,
              checked: captions.selected === index,
              select: () => this.selectCaptions(index),
            })),
          ]),
      });
      items.push({
        label: "Caption size",
        value: CAPTION_SIZES.find(([, size]) => size === this.preferences.captionSize)?.[0],
        select: () =>
          page("Caption size", CAPTION_SIZES.map(([label, size]) => ({
            label,
            checked: size === this.preferences.captionSize,
            select: () => this.setCaptionSize(size),
          }))),
      });
    }

    items.push({
      label: "Speed",
      value: video.playbackRate === 1 ? "Normal" : `${video.playbackRate}x`,
      select: () =>
        page("Speed", SPEEDS.map((speed) => ({
          label: speed === 1 ? "Normal" : `${speed}x`,
          checked: video.playbackRate === speed,
          select: () => this.setSpeed(speed),
        }))),
    });
    items.push({ label: "Loop", value: video.loop ? "On" : "Off", select: () => void (video.loop = !video.loop) });
    items.push({
      label: "Playback details",
      value: this.stats.hidden ? "Off" : "On",
      select: () => {
        this.stats.hidden = !this.stats.hidden;
        this.updateStats();
      },
    });
    items.push({
      label: "Keyboard shortcuts",
      select: () => {
        this.help.hidden = false;
        this.menu.close();
      },
    });
    return { title: "Settings", items };
  }

  private audioChoices(): MenuItem[] {
    const { engine, video } = this;
    if (engine) {
      return engine.audioTracks.map(({ name, language }, index) => ({
        label: trackName(name, language),
        checked: engine.audioTrack === index,
        select: () => engine.setAudioTrack(index),
      }));
    }
    const tracks = Array.from(video.audioTracks ?? []);
    return tracks.map((track) => ({
      label: trackName(track.label || track.language, track.language),
      checked: track.enabled,
      select: () => tracks.forEach((other) => (other.enabled = other === track)),
    }));
  }

  private preferredCaptions() {
    const index = this.captions.tracks.findIndex(({ label }) => label === this.preferences.captions);
    return Math.max(0, index);
  }

  private selectCaptions(index: number) {
    this.captions.select(index);
    if (index >= 0) this.preferences.captions = this.captions.tracks[index].label;
    this.captionsButton.classList.toggle("hlsp-on", index >= 0);
    this.captionsButton.setAttribute("aria-pressed", String(index >= 0));
    savePreferences({ captions: index >= 0 ? this.preferences.captions : null });
  }

  private setCaptionSize(size: number) {
    this.preferences.captionSize = size;
    this.root.style.setProperty("--caption-scale", String(size));
    savePreferences({ captionSize: size });
  }

  private changeVolume(change: number) {
    const { video } = this;
    video.volume = Math.min(1, Math.max(0, Math.round((video.volume + change) * 20) / 20));
    video.muted = !video.volume;
    this.toast(`Volume ${Math.round(video.volume * 100)}%`);
  }

  private stepSpeed(step: number) {
    const index = SPEEDS.findIndex((speed) => speed >= this.video.playbackRate);
    const speed = SPEEDS[Math.min(SPEEDS.length - 1, Math.max(0, index + step))];
    this.setSpeed(speed);
    this.toast(`Speed ${speed}x`);
  }

  // --- Display ---

  private showControls() {
    this.root.classList.remove("hlsp-idle");
    clearTimeout(this.hideTimer);
    this.hideTimer = window.setTimeout(() => this.hideControls(), HIDE_AFTER_MS);
  }

  private hideControls() {
    const busy = this.video.paused || this.menu.isOpen || this.timeline.scrubbing || !this.help.hidden;
    // A keyboard user must be able to see which control has the focus.
    const focused = this.root.querySelector(".hlsp-controls :focus-visible");
    if (!busy && !focused) this.root.classList.add("hlsp-idle");
  }

  private updatePlaying() {
    const { paused, ended } = this.video;
    if (ended) setButton(this.playButton, "replay", "Play again");
    else setButton(this.playButton, paused ? "play" : "pause", paused ? "Play" : "Pause");
    this.showControls();
    if (paused) this.savePosition();
  }

  private updateVolume() {
    const { volume, muted } = this.video;
    const level = muted ? 0 : volume;
    this.volumeSlider.value = String(level);
    this.volumeSlider.style.setProperty("--level", String(level));
    setButton(this.muteButton, level ? "volume" : "muted", level ? "Mute" : "Unmute");
    savePreferences({ volume, muted });
  }

  private updateClock() {
    const { currentTime, duration } = this.video;
    const total = Number.isFinite(duration) ? duration : 0;
    const left = this.showTimeLeft ? `-${formatTime(total - currentTime)}` : formatTime(currentTime);
    this.clock.textContent = `${left} / ${formatTime(total)}`;
  }

  private updateStats() {
    if (this.stats.hidden) return;
    const { video, engine, bandwidth } = this;
    const level = engine?.levels[engine.playingLevel];
    const { droppedVideoFrames, totalVideoFrames } = video.getVideoPlaybackQuality();
    const ahead = (rangeAt(video.buffered, video.currentTime)?.[1] ?? video.currentTime) - video.currentTime;
    const rows: [string, string][] = [
      ["Resolution", `${video.videoWidth} x ${video.videoHeight}`],
      ["Loaded ahead", `${ahead.toFixed(1)} s`],
      ["Dropped frames", `${droppedVideoFrames} of ${totalVideoFrames}`],
      ["Playback", engine ? "This player" : "The browser"],
    ];
    if (level) rows.splice(1, 0, ["Bitrate", formatBitrate(level.bitrate)], ["Formats", level.codecs.join(", ")]);
    if (engine) rows.push(["Connection", formatBitrate(bandwidth.bps)]);
    this.stats.replaceChildren(...rows.flatMap(([name, value]) => [el("dt", "", {}, name), el("dd", "", {}, value)]));
  }

  private toast(text: string) {
    this.message.textContent = text;
    this.message.classList.add("hlsp-visible");
    clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => this.message.classList.remove("hlsp-visible"), 1200);
  }

  private savePosition() {
    const { currentTime, duration } = this.video;
    const { storageKey } = this.options;
    this.lastSaved = Date.now();
    savePreferences({ bandwidth: Math.round(this.bandwidth.bps) });
    // Before the video has loaded its time is 0, which would erase the saved position.
    if (storageKey && this.video.readyState > 0) savePosition(storageKey, currentTime, duration);
  }
}
