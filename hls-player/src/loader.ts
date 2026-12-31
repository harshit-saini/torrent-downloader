import type { Bandwidth } from "./bandwidth.js";
import type { Buffer } from "./buffer.js";
import { type MediaPlaylist, segmentIndexAt } from "./m3u8.js";
import { delay, fetchBytes, HttpError } from "./network.js";

/** Seconds of played video to keep, so short rewinds need no download. */
const KEEP_BEHIND = 60;

export type Source = {
  playlistUrl: string;
  mimeType: string;
  level: number;
  /** Whether a slow download may be given up for a lower level. */
  canGoLower: boolean;
};

export type Host = {
  video: HTMLVideoElement;
  bandwidth: Bandwidth;
  /** Seconds to load ahead. Shrinks if the browser runs out of room. */
  bufferGoal: number;
  playlist(url: string): Promise<MediaPlaylist>;
  forgetPlaylist(url: string): void;
  onSlow(level: number): void;
  onLoaded(): void;
  onIdle(): void;
  onError(error: unknown): void;
};

/**
 * Keeps one SourceBuffer filled ahead of the playback position. Each step looks at what
 * is buffered and loads the first missing segment, so seeking, eviction by the browser
 * and level changes all need no special bookkeeping.
 */
export class Loader {
  /** True once everything from the playback position to the end is loaded. */
  finished = false;

  private stopped = false;
  private request = new AbortController();
  private loading: { start: number; end: number } | null = null;
  private flushing: Promise<void> = Promise.resolve();
  private wakeUp = () => {};
  private lastInit = "";
  private inits = new Map<string, Uint8Array<ArrayBuffer>>();
  /** Segments that added nothing where expected. Loading them again would never end. */
  private skipped = new Set<string>();
  private loaded: { start: number; end: number; level: number }[] = [];

  constructor(
    private host: Host,
    private buffer: Buffer,
    private choose: () => Source,
  ) {}

  async run() {
    while (!this.stopped) {
      try {
        if (await this.step()) continue;
        this.host.onIdle();
      } catch (error) {
        if (this.stopped) return;
        if (this.request.signal.aborted) continue;
        const time = this.host.video.currentTime;
        if (this.buffer.endAt(time) - time < 2) {
          this.host.onError(error);
          return;
        }
        // There is still something to play, so the connection has time to come back.
        await delay(2000, this.request.signal).catch(() => {});
        continue;
      }
      await new Promise<void>((resolve) => {
        this.wakeUp = resolve;
        setTimeout(resolve, 1000);
      });
    }
  }

  stop() {
    this.stopped = true;
    this.request.abort();
    this.wakeUp();
  }

  onSeek() {
    const time = this.host.video.currentTime;
    this.skipped.clear();
    const useful = this.loading && this.loading.start <= time && time < this.loading.end;
    if (this.loading && !useful && !this.buffer.has(time)) this.request.abort();
    this.wakeUp();
  }

  /** Drop all but what is on screen, so that a newly chosen level shows soon but without a pause. */
  replaceLevel() {
    const time = this.host.video.currentTime;
    const playing = this.loaded.findLast(({ start, end }) => start <= time && time < end);
    // Leave at least a second to load the replacement.
    let cut = playing ? playing.end : time;
    if (cut - time < 1) cut += playing ? playing.end - playing.start : 0;
    this.flush(cut);
    if (playing) this.flushing = this.buffer.remove(0, playing.start).catch(() => {});
  }

  /** Drop everything, for a different audio track. */
  replaceAll() {
    this.flush(0);
  }

  private flush(from: number) {
    this.request.abort();
    this.skipped.clear();
    this.finished = false;
    this.flushing = this.buffer.remove(from, Infinity).catch(() => {});
    this.wakeUp();
  }

  /** The level of the video at a time, or -1. */
  levelAt(time: number) {
    return this.loaded.findLast(({ start, end }) => start <= time && time < end)?.level ?? -1;
  }

  /** Loads one missing segment. Returns false if there is nothing to load now. */
  private async step(): Promise<boolean> {
    this.request = new AbortController();
    const { signal } = this.request;
    await this.flushing;
    const source = this.choose();
    const playlist = await this.host.playlist(source.playlistUrl);
    signal.throwIfAborted();
    const index = this.nextSegment(playlist, source.playlistUrl);
    if (index < 0) return false;

    const { start, duration } = playlist.segments[index];
    this.loading = { start, end: start + duration };
    let part: Awaited<ReturnType<Loader["fetchSegment"]>>;
    try {
      part = await this.fetchSegment(source, index, signal);
    } finally {
      this.loading = null;
    }
    signal.throwIfAborted();

    if (part.init && part.initKey !== this.lastInit) {
      await this.buffer.changeType(source.mimeType);
      await this.buffer.append(part.init);
      this.lastInit = part.initKey;
    }
    if (!(await this.append(part.data))) return false;

    if (!this.buffer.has(start + duration / 2)) this.skipped.add(`${source.playlistUrl} ${index}`);
    this.loaded.push({ start, end: start + duration, level: source.level });
    if (this.loaded.length > 200) this.loaded.shift();
    this.host.onLoaded();
    await this.buffer.remove(0, this.host.video.currentTime - KEEP_BEHIND);
    return true;
  }

  private nextSegment({ segments }: MediaPlaylist, playlistUrl: string): number {
    const time = this.host.video.currentTime;
    let index = segmentIndexAt(segments, time);
    for (; index < segments.length; index++) {
      const { start, duration } = segments[index];
      if (start > time + this.host.bufferGoal) break;
      const present = this.buffer.has(start + duration / 2);
      if (!present && !this.skipped.has(`${playlistUrl} ${index}`)) return index;
    }
    this.finished = index >= segments.length;
    return -1;
  }

  private async fetchSegment(source: Source, index: number, signal: AbortSignal) {
    const load = async () => {
      const { segments } = await this.host.playlist(source.playlistUrl);
      const segment = segments[index];
      // Signed links differ each time, so compare files without their query.
      const initKey = `${segment.init?.url.split("?")[0]} ${segment.init?.range?.offset ?? 0}`;
      let init = this.inits.get(initKey);
      if (!init && segment.init) {
        init = await fetchBytes(segment.init, signal);
        this.inits.set(initKey, init);
      }
      const started = performance.now();
      const data = await fetchBytes(segment, signal, (loaded, total, seconds) => {
        if (source.canGoLower) this.checkSpeed(source.level, loaded, total, seconds);
      });
      this.host.bandwidth.add(data.length, (performance.now() - started) / 1000);
      return { data, init, initKey };
    };
    try {
      return await load();
    } catch (error) {
      // Signed links expire. A fresh playlist has new ones.
      if (!(error instanceof HttpError && [401, 403, 410].includes(error.status))) throw error;
      this.host.forgetPlaylist(source.playlistUrl);
      return load();
    }
  }

  /** Gives up on a segment that would arrive too late, to load a smaller one instead. */
  private checkSpeed(level: number, loaded: number, total: number, seconds: number) {
    const { video, bandwidth } = this.host;
    if (seconds < 1.5 || !total || video.paused) return;
    const ahead = this.buffer.endAt(video.currentTime) - video.currentTime;
    if (((total - loaded) / loaded) * seconds <= ahead) return;
    // Counts in full although it is incomplete, because the drop is certain.
    bandwidth.add(loaded, seconds, 2);
    this.host.onSlow(level);
    this.request.abort();
  }

  /** Returns false if the browser has no room for the data now. */
  private async append(data: Uint8Array<ArrayBuffer>): Promise<boolean> {
    const isFull = (error: unknown) => (error as Error).name === "QuotaExceededError";
    try {
      await this.buffer.append(data);
      return true;
    } catch (error) {
      if (!isFull(error)) throw error;
    }
    this.host.bufferGoal = Math.max(8, this.host.bufferGoal / 2);
    await this.buffer.remove(0, this.host.video.currentTime - 5);
    try {
      await this.buffer.append(data);
      return true;
    } catch (error) {
      if (!isFull(error)) throw error;
      return false;
    }
  }
}
