import { Bandwidth, chooseLevel } from "./bandwidth.js";
import { Buffer, rangeAt } from "./buffer.js";
import { type Host, Loader } from "./loader.js";
import {
  isMasterPlaylist,
  type Level,
  type MediaPlaylist,
  parseMasterPlaylist,
  parseMediaPlaylist,
  type Track,
  UnsupportedError,
} from "./m3u8.js";
import { fetchText } from "./network.js";
import { type Cue, parseVtt } from "./vtt.js";

const BUFFER_GOAL = 45;
const AUDIO_CODEC = /^(mp4a|opus|ac-3|ec-3|flac|fLaC)/i;

type Options = {
  video: HTMLVideoElement;
  url: string;
  startTime: number;
  bandwidth: Bandwidth;
  onError(error: unknown): void;
};

/** Plays an on-demand HLS stream with fragmented MP4 segments through Media Source Extensions. */
export class Engine {
  /** Playable levels, from low to high. */
  levels: Level[] = [];
  audioTracks: Track[] = [];
  subtitleTracks: Track[] = [];
  thumbnailsUrl?: string;
  /** The level chosen by hand, or -1 to follow the bandwidth. */
  chosenLevel = -1;
  audioTrack = 0;

  private abort = new AbortController();
  private mediaSource = new MediaSource();
  private objectUrl = "";
  private playlists = new Map<string, Promise<MediaPlaylist>>();
  private buffers: Buffer[] = [];
  private videoLoader?: Loader;
  private audioLoader?: Loader;
  private slowLimit = Infinity;
  private timer = 0;

  constructor(private options: Options) {}

  static isSupported() {
    return typeof MediaSource !== "undefined";
  }

  async load() {
    const { video, url, startTime } = this.options;
    const text = await fetchText(url, this.abort.signal);
    if (!isMasterPlaylist(text)) {
      throw new UnsupportedError("Use the address of the master playlist, which lists the qualities");
    }
    const master = parseMasterPlaylist(text, url);
    this.thumbnailsUrl = master.thumbnails;
    this.levels = master.levels
      .filter((level) => level.codecs.length && MediaSource.isTypeSupported(mimeType("video", level.codecs)))
      .sort((a, b) => a.bitrate - b.bitrate);
    if (!this.levels.length) throw new UnsupportedError("This browser cannot play this video format");

    const best = this.levels[this.levels.length - 1];
    const inGroup = (type: Track["type"], group?: string) =>
      master.tracks.filter((track) => track.type === type && track.group === group);
    this.audioTracks = inGroup("AUDIO", best.audioGroup).filter((track) => track.url);
    this.subtitleTracks = inGroup("SUBTITLES", best.subtitleGroup).filter((track) => track.url);
    this.audioTrack = Math.max(0, this.audioTracks.findIndex((track) => track.isDefault));

    const first = await this.playlist(this.levels[this.pickLevel()].url);
    if (!first.segments[0]?.init) {
      throw new UnsupportedError("Only streams with fragmented MP4 segments are supported");
    }

    await this.open(video);
    this.mediaSource.duration = first.duration;
    this.createLoaders(best);
    if (startTime) video.currentTime = startTime;
    video.addEventListener("seeking", this.onSeeking);
    this.timer = window.setInterval(() => this.skipGap(), 250);
    this.videoLoader!.run();
    this.audioLoader?.run();
  }

  destroy() {
    this.abort.abort();
    clearInterval(this.timer);
    this.videoLoader?.stop();
    this.audioLoader?.stop();
    const { video } = this.options;
    video.removeEventListener("seeking", this.onSeeking);
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      video.removeAttribute("src");
      video.load();
    }
  }

  setLevel(index: number) {
    if (index === this.chosenLevel) return;
    this.chosenLevel = index;
    this.slowLimit = Infinity;
    if (index >= 0 && index !== this.playingLevel) this.videoLoader?.replaceLevel();
  }

  setAudioTrack(index: number) {
    if (index === this.audioTrack) return;
    this.audioTrack = index;
    this.audioLoader?.replaceAll();
  }

  /** The level on screen now, or -1 before anything is loaded. */
  get playingLevel() {
    return this.videoLoader?.levelAt(this.options.video.currentTime) ?? -1;
  }

  async loadSubtitles(track: Track): Promise<Cue[]> {
    // Signed links in a playlist that was loaded long ago may have expired.
    this.playlists.delete(track.url!);
    const { segments } = await this.playlist(track.url!);
    const texts = await Promise.all(segments.map(({ url }) => fetchText(url, this.abort.signal)));
    return texts.flatMap(parseVtt);
  }

  playlist(url: string): Promise<MediaPlaylist> {
    let playlist = this.playlists.get(url);
    if (!playlist) {
      playlist = fetchText(url, this.abort.signal).then((text) => parseMediaPlaylist(text, url));
      playlist.catch(() => this.playlists.delete(url));
      this.playlists.set(url, playlist);
    }
    return playlist;
  }

  private open(video: HTMLVideoElement) {
    return new Promise<void>((resolve) => {
      this.mediaSource.addEventListener("sourceopen", () => resolve(), { once: true });
      this.objectUrl = URL.createObjectURL(this.mediaSource);
      video.src = this.objectUrl;
    });
  }

  private createLoaders(best: Level) {
    const engine = this;
    const { video, bandwidth, onError } = this.options;
    const host: Host = {
      video,
      bandwidth,
      bufferGoal: BUFFER_GOAL,
      playlist: (url) => engine.playlist(url),
      forgetPlaylist: (url) => engine.playlists.delete(url),
      onSlow: (level) => (engine.slowLimit = level - 1),
      onLoaded: () => {},
      onIdle: () => engine.endIfFinished(),
      onError,
    };
    const addBuffer = (type: string) => {
      const buffer = new Buffer(this.mediaSource.addSourceBuffer(type), type);
      this.buffers.push(buffer);
      return buffer;
    };

    const separateAudio = this.audioTracks.length > 0;
    const videoType = (level: Level) =>
      mimeType("video", level.codecs.filter((codec) => !separateAudio || !AUDIO_CODEC.test(codec)));
    const videoHost = { ...host, onLoaded: () => (this.slowLimit = Infinity) };
    this.videoLoader = new Loader(videoHost, addBuffer(videoType(best)), () => {
      const level = this.pickLevel();
      return {
        level,
        playlistUrl: this.levels[level].url,
        mimeType: videoType(this.levels[level]),
        canGoLower: this.chosenLevel < 0 && level > 0,
      };
    });

    if (separateAudio) {
      const type = mimeType("audio", best.codecs.filter((codec) => AUDIO_CODEC.test(codec)));
      this.audioLoader = new Loader({ ...host }, addBuffer(type), () => ({
        level: 0,
        playlistUrl: this.audioTracks[this.audioTrack].url!,
        mimeType: type,
        canGoLower: false,
      }));
    }
  }

  private pickLevel() {
    if (this.chosenLevel >= 0) return this.chosenLevel;
    const { video, bandwidth } = this.options;
    const height = video.clientHeight * (window.devicePixelRatio || 1) || Infinity;
    return Math.max(0, Math.min(this.slowLimit, chooseLevel(this.levels, bandwidth.bps, height)));
  }

  private onSeeking = () => {
    this.videoLoader?.onSeek();
    this.audioLoader?.onSeek();
  };

  private endIfFinished() {
    const finished = this.videoLoader?.finished && (this.audioLoader?.finished ?? true);
    const busy = this.buffers.some((buffer) => buffer.busy);
    if (finished && !busy && this.mediaSource.readyState === "open") this.mediaSource.endOfStream();
  }

  /** Streams can have small holes, often at the very start. Browsers stop there, so step over. */
  private skipGap() {
    const { video } = this.options;
    if (video.readyState > 2 || rangeAt(video.buffered, video.currentTime, 0)) return;
    for (let i = 0; i < video.buffered.length; i++) {
      const gap = video.buffered.start(i) - video.currentTime;
      if (gap > 0 && gap < 0.5) {
        video.currentTime = video.buffered.start(i) + 0.001;
        return;
      }
    }
  }
}

const mimeType = (kind: "video" | "audio", codecs: string[]) =>
  `${kind}/mp4; codecs="${codecs.join(",")}"`;
